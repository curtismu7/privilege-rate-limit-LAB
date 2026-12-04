// Bounded, read-only real gateway measurement. The key is held only in this closure and is not returned or logged.
// All gateway calls use the Anthropic Messages lane; no redirect is followed and only observed response fields are reported.
import { Buffer } from 'node:buffer';
import http from 'node:http';
import https from 'node:https';
import {
  DEFAULT_MODEL, KEY_NAME, LANE_PATH, MODEL_NAME, URL_NAME, decideGatewayCall,
  gatewaySelfTest, isPrivateAddress, makeLookup, parseGatewayUrl, readConfig, readRealSettings,
} from './realGatewayPolicy.js';
import { headerAllowed, isMessagesResponse, numericUsage, observedHeaders, PROFILES, responseMessage, scrub, seriesFor } from './realMeasurement.js';

export { DEFAULT_MODEL, KEY_NAME, LANE_PATH, MODEL_NAME, URL_NAME, decideGatewayCall, gatewaySelfTest, headerAllowed, isPrivateAddress, makeLookup, parseGatewayUrl, PROFILES, readRealSettings };

export const REAL_LIMITS = Object.freeze({
  perMinute: 6,
  perDay: 30,
  maxAttempts: 5,
  maxRunMs: 90_000,
  timeoutMs: 20_000,
  maxTokens: 16, // A deliberately cheap probe, not a chat or an interpretation of the answer.
  maxRequestBytes: 4096,
  maxResponseBytes: 128 * 1024,
  maxHeaderValueChars: 240,
  maxHeaders: 16,
  maxErrorChars: 300,
});

const PROBE = 'Reply with OK.';
const HOUR_DAY_MS = 86_400_000;
const minuteMs = 60_000;
const refusal = (status, code, message) => ({ refused: { status, code, message } });
const wallDate = (now) => {
  try {
    const value = now();
    if (Number.isFinite(value)) return new Date(value).toISOString();
  } catch { /* a broken clock is named without fabricating a time */ }
  return null;
};
const positiveInteger = (value, fallback) => Number.isInteger(value) && value > 0 ? value : fallback;

export function createRealGateway({ env = {}, now = () => Date.now(), log = () => {}, testOverride = null } = {}) {
  const test = testOverride && typeof testOverride === 'object' ? testOverride : {};
  const settings = readConfig(env, { allowLoopbackHttp: test.allowLoopbackHttp === true });
  const { secret } = settings;
  const limits = Object.freeze({
    ...REAL_LIMITS,
    timeoutMs: positiveInteger(test.timeoutMs, REAL_LIMITS.timeoutMs),
    maxRunMs: positiveInteger(test.maxRunMs, REAL_LIMITS.maxRunMs),
    perMinute: positiveInteger(test.perMinute, REAL_LIMITS.perMinute),
    perDay: positiveInteger(test.perDay, REAL_LIMITS.perDay),
    maxResponseBytes: positiveInteger(test.maxResponseBytes, REAL_LIMITS.maxResponseBytes),
  });
  const loopbackTest = test.allowLoopbackHttp === true && settings.available && settings.origin?.startsWith('http:');
  const transport = typeof test.request === 'function' ? test.request : null;
  const testLookup = typeof test.lookup === 'function' ? test.lookup : undefined;
  const calls = []; // Call-start times, including failures and timeouts. Reset cannot touch this closure.
  let current = settings.available ? 'real' : 'mock';
  let busy = false;

  const mode = {
    get: () => current,
    set(next) {
      if (next === 'mock') { current = 'mock'; return { ok: true, source: current }; }
      if (next !== 'real') return { ok: false, status: 400, code: 'PRL_BAD_SOURCE', message: 'source must be "mock" or "real".' };
      if (!settings.available) return { ok: false, status: 409, code: 'PRL_REAL_NOT_AVAILABLE', message: settings.reason };
      current = 'real';
      return { ok: true, source: current };
    },
  };

  const used = () => {
    const timestamp = wallDate(now);
    const t = timestamp ? Date.parse(timestamp) : 0;
    while (calls.length && calls[0] <= t - HOUR_DAY_MS) calls.shift();
    return { minute: calls.filter((call) => call > t - minuteMs).length, day: calls.length };
  };

  const logResult = (n, outcome, status, latencyMs) => {
    const at = wallDate(now) ?? 'unavailable';
    log(`${at} privilege-rate-limit-lab real-attempt n=${n} outcome=${scrub(outcome, 40, secret)} status=${status ?? 'none'} latencyMs=${latencyMs}`);
  };

  // An injected request is transport-only, never a setting: tests may run the exact response/evidence handling without a real connection.
  function send(target, bodyText, signal, remainingMs) {
    const requestTimeoutMs = Math.floor(Math.min(limits.timeoutMs, Math.max(1, remainingMs)));
    const deadline = AbortSignal.timeout(requestTimeoutMs);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    if (transport) {
      // Bound an injected transport too, even when its own abort-signal handling is faulty.
      let timer;
      let abort;
      const bounded = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('transport deadline'), { code: remainingMs < limits.timeoutMs ? 'PRL_RUN_TIMEOUT' : 'PRL_TIMEOUT' })), requestTimeoutMs);
        abort = () => reject(Object.assign(new Error('transport aborted'), { code: signal?.aborted ? 'PRL_STOPPED' : remainingMs < limits.timeoutMs ? 'PRL_RUN_TIMEOUT' : 'PRL_TIMEOUT' }));
        combined.addEventListener('abort', abort, { once: true });
      });
      return Promise.race([
        transport(target, { method: 'POST', body: bodyText, headers: { 'content-type': 'application/json' } }, combined),
        bounded,
      ]).finally(() => { clearTimeout(timer); combined.removeEventListener('abort', abort); });
    }
    return new Promise((resolve, reject) => {
      const module = target.protocol === 'http:' ? http : https;
      const onAbort = () => req.destroy(Object.assign(new Error('aborted'), {
        code: signal?.aborted ? 'PRL_STOPPED' : remainingMs < limits.timeoutMs ? 'PRL_RUN_TIMEOUT' : 'PRL_TIMEOUT',
      }));
      combined.addEventListener('abort', onAbort, { once: true });
      const failure = (error) => {
        const named = new Error('request failed');
        named.code = error?.code && /^[A-Z0-9_]{3,40}$/.test(error.code) ? error.code : 'PRL_NETWORK';
        return named;
      };
      if (combined.aborted) {
        reject(Object.assign(new Error('aborted'), { code: signal?.aborted ? 'PRL_STOPPED' : 'PRL_TIMEOUT' }));
        return;
      }
      const lookup = loopbackTest ? undefined : makeLookup(testLookup);
      const req = module.request(target, {
        method: 'POST', agent: false, signal: combined,
        ...(lookup ? { lookup } : {}),
        headers: {
          'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${secret}`,
          'anthropic-version': '2023-06-01', 'content-length': Buffer.byteLength(bodyText), connection: 'close',
          'user-agent': 'privilege-rate-limit-lab',
        },
      }, (res) => {
        const chunks = []; let size = 0; let tooLarge = false; let finished = false;
        const finish = (response) => {
          if (finished) return;
          finished = true;
          combined.removeEventListener('abort', onAbort);
          resolve(response);
        };
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size <= limits.maxResponseBytes) chunks.push(chunk);
          else if (!tooLarge) { tooLarge = true; res.destroy(); finish({ status: res.statusCode, headers: res.headers, tooLarge: true }); }
        });
        res.on('end', () => finish({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'), tooLarge: false }));
        res.on('close', () => { if (tooLarge) finish({ status: res.statusCode, headers: res.headers, tooLarge: true }); });
        res.on('error', (error) => { if (!tooLarge) { finished = true; reject(failure(error)); } });
      });
      req.on('error', (error) => {
        combined.removeEventListener('abort', onAbort);
        reject(failure(error));
      });
      req.end(bodyText);
    });
  }

  let inFlight = 0;
  async function attemptOnce(n, profile, startedPerf, signal) {
    const attemptStarted = performance.now();
    const base = {
      n, profile, at: wallDate(now), endedAt: null, sent: false, outcome: 'error', status: null,
      latencyMs: null, usage: null, requestId: null, bodyId: null, headers: [], error: null,
    };
    const finish = (part) => {
      const endedPerf = performance.now();
      const endedMs = Math.max(0, endedPerf - startedPerf);
      const attempt = {
        ...base, ...part, endedAt: wallDate(now),
        latencyMs: Math.max(0, Math.round(endedPerf - attemptStarted)),
        _endedMs: endedMs, _inFlightAfter: inFlight,
      };
      return attempt;
    };
    if (performance.now() - startedPerf >= limits.maxRunMs) return finish({ error: { code: 'PRL_RUN_TIMEOUT', message: `the run's ${limits.maxRunMs} ms duration cap was reached before this attempt was sent` } });
    const body = JSON.stringify({ model: settings.model, max_tokens: limits.maxTokens, messages: [{ role: 'user', content: PROBE }] });
    if (Buffer.byteLength(body) > limits.maxRequestBytes) return finish({ error: { code: 'PRL_REQUEST_TOO_LARGE', message: 'the bounded request body is over the request-size cap' } });
    const target = new URL(`${settings.base}${LANE_PATH}`);
    const decision = decideGatewayCall(target.href, { mode: current, origin: settings.origin, loopbackTest });
    if (!decision.allow) return finish({ error: { code: decision.code, message: decision.reason } });
    if (signal?.aborted) return finish({ error: { code: 'PRL_STOPPED', message: 'stopped before this request was sent' } });
    calls.push(Date.parse(wallDate(now) ?? '1970-01-01T00:00:00.000Z'));
    base.sent = true; // transport started; aborted delivery and receipt by the gateway are unknown
    inFlight += 1;
    let response;
    try { response = await send(target, body, signal, limits.maxRunMs - (performance.now() - startedPerf)); } catch (error) {
      inFlight = Math.max(0, inFlight - 1);
      const timedOut = error.name === 'TimeoutError' || error.code === 'ABORT_ERR';
      const deadlineCode = performance.now() - startedPerf >= limits.maxRunMs - 1 ? 'PRL_RUN_TIMEOUT' : 'PRL_TIMEOUT';
      const code = signal?.aborted || error.code === 'PRL_STOPPED' ? 'PRL_STOPPED'
        : error.code === 'PRL_RUN_TIMEOUT' || error.code === 'PRL_TIMEOUT' ? error.code
          : timedOut ? deadlineCode : error.code;
      const lookup = {
        PRL_STOPPED: ['stopped', 'stopping prevented further work; an already-sent request cannot be unsent'],
        PRL_TIMEOUT: ['timeout', `the gateway did not answer within ${limits.timeoutMs} ms`],
        PRL_RUN_TIMEOUT: ['run_timeout', `the run's ${limits.maxRunMs} ms total duration cap was reached`],
        PRL_PRIVATE_ADDRESS: ['private_address', 'the gateway resolves to a private or loopback address, so the connection was refused'],
      };
      const [name, message] = lookup[code] ?? ['unreachable', `the lab could not reach or read the gateway (${scrub(code ?? 'PRL_NETWORK', 40, secret)})`];
      const attempt = finish({ error: { code: name, message } });
      logResult(n, 'error', null, attempt.latencyMs);
      return attempt;
    }
    inFlight = Math.max(0, inFlight - 1);
    const headers = observedHeaders(response.headers, { secret, maxHeaders: limits.maxHeaders, valueChars: limits.maxHeaderValueChars });
    const requestId = headers.find((header) => ['x-request-id', 'request-id', 'x-correlation-id'].includes(header.name))?.value ?? null;
    const retryAfter = headers.find((header) => header.name === 'retry-after')?.value ?? null;
    const seen = { status: response.status ?? null, headers, requestId, retryAfter };
    if (response.tooLarge) {
      const attempt = finish({ ...seen, error: { code: 'response_too_large', message: `the response exceeded ${limits.maxResponseBytes} bytes and was not parsed` } });
      logResult(n, 'error', attempt.status, attempt.latencyMs); return attempt;
    }
    let json = null;
    try { json = JSON.parse(response.text ?? ''); } catch { /* a non-JSON response is named below */ }
    const message = scrub(responseMessage(json, response.text), limits.maxErrorChars, secret);
    if (response.status === 429) {
      const attempt = finish({ ...seen, outcome: 'rate_limited_observed', error: { code: 'rate_limited_observed', message: `the gateway answered HTTP 429; its key, application, provider or Redis origin is unknown unless the response reports it.${message ? ` Gateway message (observed): ${message}` : ''}` } });
      logResult(n, 'rate_limited_observed', response.status, attempt.latencyMs); return attempt;
    }
    if (response.status >= 400 && response.status < 600) {
      const attempt = finish({ ...seen, outcome: 'refused', error: { code: 'gateway_refused', message: `the gateway refused the request with HTTP ${response.status}; its reason is unknown unless the response reports it.${message ? ` Gateway message (observed): ${message}` : ''}` } });
      logResult(n, 'refused', response.status, attempt.latencyMs); return attempt;
    }
    if (response.status >= 300 && response.status < 400) {
      const attempt = finish({ ...seen, outcome: 'refused', error: { code: 'redirect_not_followed', message: `the gateway answered HTTP ${response.status}; the lab did not follow the redirect` } });
      logResult(n, 'refused', response.status, attempt.latencyMs); return attempt;
    }
    if (response.status < 200 || response.status >= 300 || !isMessagesResponse(json)) {
      const attempt = finish({ ...seen, error: { code: 'bad_response', message: 'the response was not a 2xx Anthropic Messages answer with text content; no success or cache meaning was assumed' } });
      logResult(n, 'error', response.status, attempt.latencyMs); return attempt;
    }
    const attempt = finish({
      ...seen, outcome: 'allowed', usage: numericUsage(json.usage),
      bodyId: typeof json.id === 'string' ? scrub(json.id, 120, secret) : null,
      model: typeof json.model === 'string' ? scrub(json.model, 100, secret) : null,
      stopReason: typeof json.stop_reason === 'string' ? scrub(json.stop_reason, 50, secret) : null,
    });
    logResult(n, 'allowed', response.status, attempt.latencyMs);
    return attempt;
  }

  function normalizeProfile(input) {
    const raw = typeof input === 'string' ? { profile: input } : (input && typeof input === 'object' && !Array.isArray(input) ? input : {});
    if (Object.keys(raw).some((key) => key !== 'profile' && key !== 'signal')) return null;
    if (typeof raw.profile !== 'string' || !Object.hasOwn(PROFILES, raw.profile)) return null;
    if (raw.signal !== undefined && (!raw.signal || typeof raw.signal.aborted !== 'boolean' || typeof raw.signal.addEventListener !== 'function')) return null;
    return { profile: raw.profile, signal: raw.signal };
  }

  async function run(input) {
    if (!settings.available) return refusal(409, 'PRL_REAL_NOT_AVAILABLE', settings.reason);
    if (current !== 'real') return refusal(409, 'PRL_REAL_NOT_ACTIVE', 'switch to Real before starting a real measurement.');
    const options = normalizeProfile(input);
    if (!options) return refusal(400, 'PRL_INVALID_PROFILE', `profile must be serial, burst or concurrent; only an optional AbortSignal may accompany it. Attempt caps: serial ${PROFILES.serial}, burst ${PROFILES.burst}, concurrent ${PROFILES.concurrent}.`);
    if (busy) return refusal(429, 'PRL_BUSY', 'another real measurement is running; wait for it to finish before starting one.');
    const count = PROFILES[options.profile];
    const budget = used();
    if (budget.minute + count > limits.perMinute) return refusal(429, 'PRL_MINUTE_CAP', `this profile needs ${count} attempts but the conservative real gateway cap is ${limits.perMinute} per rolling minute (${budget.minute} used). Reset cannot clear it.`);
    if (budget.day + count > limits.perDay) return refusal(429, 'PRL_DAY_CAP', `this profile needs ${count} attempts but the conservative real gateway cap is ${limits.perDay} per rolling 24 hours (${budget.day} used). Reset cannot clear it.`);
    busy = true;
    const startedAt = wallDate(now);
    const startedPerf = performance.now();
    let stop = options.signal?.aborted === true;
    const stopListener = () => { stop = true; };
    options.signal?.addEventListener('abort', stopListener, { once: true });
    try {
      const pending = [];
      const shouldContinue = () => !stop && performance.now() - startedPerf < limits.maxRunMs;
      const canStart = () => shouldContinue() && pending.length < count;
      if (options.profile === 'serial') {
        while (canStart()) {
          const attempt = await attemptOnce(pending.length + 1, options.profile, startedPerf, options.signal);
          pending.push(attempt);
          // A serial failure gets no retry or filler request.
          if (attempt.outcome !== 'allowed') break;
        }
      } else {
        // Each bounded batch starts together. A reply cannot add replacement work, and Stop aborts every in-flight call.
        while (canStart()) pending.push(attemptOnce(pending.length + 1, options.profile, startedPerf, options.signal));
      }
      const observed = await Promise.all(pending);
      const { totals, series } = seriesFor(observed);
      const finished = observed.map(({ _endedMs, _inFlightAfter, ...attempt }) => attempt);
      const last = series.at(-1);
      if (last) last.inFlight = inFlight;
      const stopped = stop || finished.length < count || finished.some((attempt) => ['run_timeout', 'stopped'].includes(attempt.error?.code));
      return { result: {
        source: 'real', profile: options.profile, attempts: finished, totals, series,
        startedAt, durationMs: Math.max(0, Math.round(performance.now() - startedPerf)), stopped,
        note: 'Actual gateway responses only. In series, t is completion time since the run began. A 429 is rate_limited_observed, not a claim about a key, application, provider, Redis or refill bucket. Serial stops after any non-allowed outcome with no retry. Burst and concurrent launch their bounded batch together; every member may receive a refusal and none is replaced. Stopping aborts all in-flight transport but cannot unsend an already-sent request.',
      } };
    } finally {
      options.signal?.removeEventListener('abort', stopListener);
      busy = false;
    }
  }

  return {
    mode,
    available: () => settings.available,
    reason: () => settings.reason,
    allowedHost: () => settings.available && current === 'real' ? settings.host : null,
    status: () => ({
      available: settings.available, reason: settings.reason, active: current === 'real', source: current,
      via: settings.available ? settings.base : null, host: settings.available ? settings.host : null,
      model: settings.model, lane: LANE_PATH, used: used(),
      limits: { ...limits, profiles: { ...PROFILES } },
      headerRule: 'Only "ids/rate/Retry-After" response headers on the allowlist; no inferred rate limiting or Reset clearing of global caps.',
    }),
    run,
  };
}
