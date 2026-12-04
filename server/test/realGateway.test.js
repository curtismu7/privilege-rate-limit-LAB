// Server tests for the real measurement modules. All network responses are local loopback fakes; no live credentials or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRealGateway, gatewaySelfTest, isPrivateAddress, LANE_PATH, makeLookup, parseGatewayUrl } from '../src/realGateway.js';
import { numericUsage, observedHeaders, seriesFor } from '../src/realMeasurement.js';

const KEY = 'prl-sentinel-test-key-never-a-credential';
const OVERRIDE = Object.freeze({ allowLoopbackHttp: true });
const S = (rest) => `https://${rest}`;
const reply = (n = 1, extra = {}) => ({
  status: 200,
  headers: { 'x-request-id': `request-${n}`, 'x-ratelimit-remaining': '1', 'x-private-header': 'do not return', ...(extra.headers ?? {}) },
  json: { id: `message-${n}`, model: 'observed-model', stop_reason: 'max_tokens', content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 5 + n, output_tokens: 1, nested: { ignored: true } }, ...(extra.json ?? {}) },
});

async function fakeGateway(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const json = JSON.parse(raw);
      seen.push({ method: req.method, url: req.url, headers: req.headers, json });
      const answer = await handler(req, seen.length, json);
      if (answer === 'hang') return;
      res.writeHead(answer.status ?? 200, answer.headers ?? {});
      res.end(answer.raw ?? JSON.stringify(answer.json ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    seen,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

function envFor(gateway, model) {
  return {
    PRL_LLM_GATEWAY_URL: gateway.url,
    PRL_LLM_VIRTUAL_KEY: KEY,
    ...(model ? { PRL_LLM_MODEL: model } : {}),
  };
}

const gatewayFor = (gateway, more = {}) => createRealGateway({
  env: envFor(gateway), now: () => 1_794_182_400_000, testOverride: { allowLoopbackHttp: true }, ...more,
});

async function withGateway(handler, options, fn) {
  if (typeof options === 'function') { fn = options; options = {}; }
  const server = await fakeGateway(handler);
  const logs = [];
  const gateway = gatewayFor(server, { log: (line) => logs.push(line), ...options });
  try { return await fn(gateway, server, logs); } finally { await server.close(); }
}

test('real mode defaults on only when configured; strict mode transitions have PRL errors and no key in public state', async () => {
  const unavailable = createRealGateway({ env: {} });
  assert.equal(unavailable.mode.get(), 'mock');
  assert.equal(unavailable.available(), false);
  const refused = unavailable.mode.set('real');
  assert.equal(refused.status, 409);
  assert.match(refused.code, /^PRL_/);
  assert.match(refused.message, /PRL_LLM_GATEWAY_URL.*PRL_LLM_VIRTUAL_KEY/);
  assert.equal(unavailable.mode.set('live').status, 400);
  assert.equal((await unavailable.run('serial')).refused.status, 409);

  await withGateway(() => reply(), {}, async (gateway) => {
    assert.equal(gateway.mode.get(), 'real');
    assert.equal(gateway.allowedHost(), '127.0.0.1');
    assert.deepEqual(gateway.status().model, 'claude-sonnet-5-5');
    assert.equal(gateway.mode.set('mock').source, 'mock');
    assert.equal(gateway.allowedHost(), null);
    assert.equal((await gateway.run('serial')).refused.code, 'PRL_REAL_NOT_ACTIVE');
    assert.equal(gateway.mode.set('real').source, 'real');
    assert.equal(gateway.mode.set('bad').status, 400);
    assert.equal(JSON.stringify(gateway).includes(KEY), false);
  });
});

const UNAVAILABLE = [
  [{ PRL_LLM_VIRTUAL_KEY: KEY }, /URL is not/],
  [{ PRL_LLM_GATEWAY_URL: 'https://gateway.example' }, /key is not/],
  [{ PRL_LLM_GATEWAY_URL: 'http://gateway.example', PRL_LLM_VIRTUAL_KEY: KEY }, /https/],
  [{ PRL_LLM_GATEWAY_URL: S('10.0.0.1'), PRL_LLM_VIRTUAL_KEY: KEY }, /public host/],
  [{ PRL_LLM_GATEWAY_URL: 'https://alice:hunter2@gateway.example', PRL_LLM_VIRTUAL_KEY: KEY }, /user name or password/],
  [{ PRL_LLM_GATEWAY_URL: 'https://gateway.example/?key=value', PRL_LLM_VIRTUAL_KEY: KEY }, /query or fragment/],
  [{ PRL_LLM_GATEWAY_URL: 'https://gateway.example', PRL_LLM_VIRTUAL_KEY: `${KEY} bad` }, /cannot go in a header/],
  [{ PRL_LLM_GATEWAY_URL: 'https://gateway.example', PRL_LLM_VIRTUAL_KEY: KEY, PRL_LLM_MODEL: 'bad model!' }, /PRL_LLM_MODEL/],
];
for (const [env, message] of UNAVAILABLE) {
  test(`configuration unavailable: ${message}`, () => {
    const gateway = createRealGateway({ env });
    assert.equal(gateway.available(), false);
    assert.match(gateway.reason(), message);
    assert.equal(gateway.mode.set('real').status, 409);
    for (const text of [JSON.stringify(gateway.status()), gateway.reason()]) {
      assert.equal(text.includes(KEY), false);
      assert.equal(text.includes('hunter2'), false);
      assert.equal(text.includes('alice'), false);
    }
  });
}

test('public https origin policy, DNS checking and self-test are narrow', async () => {
  for (const raw of ['https://gateway.example', 'https://gateway.example:8443/base/', S('203.0.114.9')]) assert.equal(parseGatewayUrl(raw).ok, true);
  for (const raw of ['', 'ftp://gateway.example', 'http://127.0.0.1:9', S('127.0.0.1'), S('2130706433'), S('[::1]'), S('[::ffff:127.0.0.1]'), S('fc00::1'), S('printer.local'), S('intranet'), 'https://gateway.example/#fragment', 'https://gateway.example:0']) assert.equal(parseGatewayUrl(raw).ok, false, raw);
  assert.equal(parseGatewayUrl('http://127.0.0.1:9', { allowLoopbackHttp: true }).ok, true);
  assert.equal(parseGatewayUrl('https://127.0.0.1', { allowLoopbackHttp: true }).ok, false);
  for (const raw of ['127.0.0.1', '10.0.0.1', '169.254.1.1', '::1', '__not_an_address__', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:0a00:0001']) assert.equal(isPrivateAddress(raw), true);
  for (const raw of ['8.8.8.8', '203.0.114.9', '2001:4860:4860::8888']) assert.equal(isPrivateAddress(raw), false);
  for (const all of [false, true]) {
    const stub = (address) => (host, options, callback) => callback(null, all ? [{ address, family: 4 }] : address, 4);
    assert.equal(await new Promise((resolve) => makeLookup(stub('127.0.0.1'))('gateway.example', {}, (error) => resolve(error.code))), 'PRL_PRIVATE_ADDRESS');
    assert.equal(await new Promise((resolve) => makeLookup(stub('203.0.114.9'))('gateway.example', {}, (error) => resolve(error))), null);
  }
  assert.equal(gatewaySelfTest().ok, true);
});

test('production https path refuses a private DNS response without attempting a connection', async () => {
  let lookups = 0;
  const gateway = createRealGateway({
    env: { PRL_LLM_GATEWAY_URL: 'https://gateway.example', PRL_LLM_VIRTUAL_KEY: KEY },
    testOverride: { lookup: (host, options, callback) => { lookups += 1; callback(null, '127.0.0.1', 4); } },
  });
  const { result } = await gateway.run('serial');
  assert.equal(result.attempts[0].error.code, 'private_address');
  assert.equal(result.attempts[0].error.message.includes('private'), true);
  assert.equal(result.attempts.length, 1);
  assert.equal(lookups, 1, 'a fatal DNS policy refusal ends the sequential profile without a replacement request');
  assert.equal(JSON.stringify(result).includes(KEY), false);
});

test('serial run: exact cheap lane, request order, timestamps, uses, ids, rate headers and compatible series; no body or credential evidence', async () => {
  await withGateway((req, n) => reply(n, { headers: { 'retry-after': '2' } }), {}, async (gateway, server, logs) => {
    const { result } = await gateway.run({ profile: 'serial' });
    assert.equal(server.seen.length, 3);
    for (const [index, request] of server.seen.entries()) {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, LANE_PATH);
      assert.equal(request.headers.authorization, `Bearer ${KEY}`);
      assert.equal(request.headers['anthropic-version'], '2023-06-01');
      assert.equal(request.json.model, 'claude-sonnet-5-5');
      assert.equal(request.json.max_tokens, 16);
      assert.equal(request.json.messages.length, 1);
      const attempt = result.attempts[index];
      assert.equal(attempt.n, index + 1);
      assert.equal(attempt.at, '2026-11-09T00:00:00.000Z');
      assert.equal(attempt.endedAt, '2026-11-09T00:00:00.000Z');
      assert.equal(attempt.status, 200);
      assert.equal(attempt.outcome, 'allowed');
      assert.equal(attempt.requestId, `request-${index + 1}`);
      assert.equal(attempt.bodyId, `message-${index + 1}`);
      assert.deepEqual(attempt.usage, { input_tokens: 6 + index, output_tokens: 1 });
      assert.ok(attempt.headers.some((header) => header.name === 'retry-after'));
      assert.equal(attempt.headers.some((header) => header.name === 'x-private-header'), false);
      assert.equal('text' in attempt, false);
      assert.equal('authorization' in attempt, false);
      assert.ok(Number.isInteger(attempt.latencyMs) && attempt.latencyMs >= 0);
    }
    assert.equal(result.startedAt, '2026-11-09T00:00:00.000Z');
    assert.deepEqual(result.totals, { requests: 3, allowed: 3, refused: 0, errors: 0 });
    assert.equal(result.series.length, 3);
    for (const tick of result.series) assert.deepEqual(Object.keys(tick).sort(), ['allowed', 'errors', 'inFlight', 'refused', 't']);
    assert.deepEqual(result.series.at(-1), { t: result.series.at(-1).t, allowed: 3, refused: 0, errors: 0, inFlight: 0 });
    assert.equal(logs.length, 3);
    assert.ok(logs.every((line) => line.startsWith('2026-11-09T00:00:00.000Z ')));
    assert.equal(logs.some((line) => line.includes(KEY) || line.includes('Reply with OK')), false);
    assert.equal(result.series.every((tick) => typeof tick.t === 'number'), true);
  });
});

test('serial 429 is distinct from other refusals and stops without a retry or filler request', async () => {
  for (const profile of ['serial']) {
    await withGateway((req, n) => (n === 1
      ? { status: 429, headers: { 'x-request-id': 'limited', 'retry-after': '17', 'x-ratelimit-remaining': '0' }, json: { error: { message: 'slow down' } } }
      : { status: 503, json: { error: { message: 'unavailable' } } }), {}, async (gateway, server) => {
      const { result } = await gateway.run(profile);
      assert.equal(server.seen.length, 1);
      assert.deepEqual(result.attempts.map((attempt) => attempt.status), [429]);
      assert.equal(result.attempts[0].outcome, 'rate_limited_observed');
      assert.equal(result.attempts[0].error.code, 'rate_limited_observed');
      assert.equal(result.attempts[0].retryAfter, '17');
      assert.match(result.attempts[0].error.message, /unknown/);
      assert.equal(result.attempts[0].usage, null);
      assert.equal(result.attempts[0].error.code !== 'gateway_refused', true);
      assert.deepEqual(result.totals, { requests: 1, allowed: 0, refused: 1, errors: 0 });
      assert.equal(gateway.status().used.minute, 1);
    });
  }
});

test('burst 429 responses are observations across the same five-call batch, never retries', async () => {
  let arrivals = 0;
  const releases = [];
  let allStarted;
  const barrier = new Promise((resolve) => { allStarted = resolve; });
  const gateway = gatewayFor({ url: 'http://127.0.0.1:9' }, {
    testOverride: {
      allowLoopbackHttp: true,
      request: async () => {
        arrivals += 1;
        if (arrivals === 5) allStarted();
        await new Promise((resolve) => releases.push(resolve));
        return { status: 429, headers: { 'retry-after': '17' }, text: JSON.stringify({ error: { message: 'slow down' } }) };
      },
    },
  });
  const running = gateway.run('burst');
  await barrier;
  assert.equal(arrivals, 5, 'all five are pending before any 429 can arrive');
  while (releases.length) releases.shift()();
  const { result } = await running;
  assert.equal(arrivals, 5);
  assert.deepEqual(result.attempts.map((attempt) => attempt.status), [429, 429, 429, 429, 429]);
  assert.equal(result.attempts.every((attempt) => attempt.error.code === 'rate_limited_observed'), true);
  assert.deepEqual(result.totals, { requests: 5, allowed: 0, refused: 5, errors: 0 });
});

test('concurrent 429 observations keep existing in-flight attempts, with no replacement or retry', async () => {
  await withGateway(async (req, n) => {
    await new Promise((resolve) => setTimeout(resolve, n === 1 ? 0 : 8));
    return n % 2 === 1
      ? { status: 429, headers: { 'x-request-id': `limited-${n}`, 'retry-after': '2' }, json: { error: { message: 'slow down' } } }
      : { status: 503, json: { error: { message: 'unavailable' } } };
  }, {}, async (gateway, server) => {
    const { result } = await gateway.run('concurrent');
    assert.equal(server.seen.length, 4);
    assert.deepEqual(result.attempts.map((attempt) => attempt.status), [429, 503, 429, 503]);
    assert.deepEqual(result.attempts.map((attempt) => attempt.outcome), ['rate_limited_observed', 'refused', 'rate_limited_observed', 'refused']);
    assert.deepEqual(result.totals, { requests: 4, allowed: 0, refused: 4, errors: 0 });
    for (const attempt of result.attempts.filter((a) => a.status === 429)) assert.equal(attempt.error.code, 'rate_limited_observed');
  });
});

for (const status of [401, 403]) {
  test(`${status} is only a gateway refusal: serial stops, the burst batch remains bounded, and an echoed key is masked`, async () => {
    for (const profile of ['serial', 'burst']) {
      await withGateway(() => ({ status, json: { error: { message: `refused ${KEY}` } } }), {}, async (gateway, server, logs) => {
        const { result } = await gateway.run(profile);
        const count = profile === 'serial' ? 1 : 5;
        assert.equal(server.seen.length, count);
        assert.equal(result.attempts.length, count);
        assert.equal(result.attempts.every((attempt) => attempt.outcome === 'refused'), true);
        assert.equal(result.attempts.every((attempt) => attempt.error.code === 'gateway_refused'), true);
        assert.equal(JSON.stringify(result).includes('key_rejected'), false);
        assert.match(result.attempts[0].error.message, /reason is unknown unless the response reports it/);
        assert.equal(JSON.stringify(result).includes(KEY), false);
        assert.ok(logs.every((line) => !line.includes(KEY)));
      });
    }
  });
}

test('concurrent attempts share the allowed four-call lane, restore request order, and report wall-time in-flight samples', async () => {
  let arrivals = 0; let maximum = 0;
  await withGateway(async (req, n) => {
    arrivals += 1; maximum = Math.max(maximum, arrivals);
    await new Promise((resolve) => setTimeout(resolve, n === 1 ? 110 : n === 2 ? 10 : 45));
    arrivals -= 1;
    return reply(n);
  }, {}, async (gateway, server) => {
    const { result } = await gateway.run({ profile: 'concurrent' });
    assert.equal(server.seen.length, 4);
    assert.ok(maximum >= 2, 'the loopback requests overlap');
    assert.deepEqual(result.attempts.map((a) => a.n), [1, 2, 3, 4]);
    for (const attempt of result.attempts) assert.ok(attempt.latencyMs > 0);
    assert.deepEqual(result.totals, { requests: 4, allowed: 4, refused: 0, errors: 0 });
    assert.ok(result.series.some((tick) => tick.inFlight > 0), 'intermediate ticks observe actually pending calls');
    assert.equal(result.series.at(-1).inFlight, 0);
  });
});

test('serial waits at a deterministic barrier; burst and concurrent start their whole bounded batches before one reply', async () => {
  for (const [profile, expected] of [['serial', 3], ['burst', 5], ['concurrent', 4]]) {
    let arrivals = 0;
    let replyCount = 0;
    let releaseReply;
    const replies = [];
    const firstArrived = new Promise((resolve) => { releaseReply = resolve; });
    const gateway = gatewayFor({ url: 'http://127.0.0.1:9' }, {
      testOverride: {
        allowLoopbackHttp: true,
        request: async () => {
          arrivals += 1;
          if (arrivals === 1) releaseReply();
          await new Promise((resolve) => replies.push(resolve));
          replyCount += 1;
          return { status: 200, headers: {}, text: JSON.stringify(reply(arrivals).json) };
        },
      },
    });
    const pending = gateway.run(profile);
    await firstArrived;
    assert.equal(arrivals, profile === 'serial' ? 1 : expected, `${profile} has the required number of calls waiting before the first reply`);
    while (replyCount < expected) {
      assert.equal(replies.length, profile === 'serial' ? 1 : expected - replyCount);
      replies.shift()();
      // Let the completed attempt settle so serial can start exactly its next call.
      await new Promise((resolve) => setImmediate(resolve));
    }
    const { result } = await pending;
    assert.equal(arrivals, expected);
    assert.equal(result.attempts.length, expected);
    assert.equal(result.totals.allowed, expected);
  }
});

test('a second real run while a run is active is refused; profile and signal inputs are bounded', async () => {
  await withGateway(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); return reply(); }, {}, async (gateway, server) => {
    const running = gateway.run('concurrent');
    assert.equal((await gateway.run('serial')).refused.code, 'PRL_BUSY');
    assert.equal((await running).result.attempts.length, 4);
    for (const input of [null, {}, '', 'invalid', 'SERIAL', ['serial'], { profile: 2 }, { profile: 'serial', max_tokens: 100 }, { profile: 'serial', model: 'other' }, { profile: 'serial', signal: {} }]) {
      const { refused } = await gateway.run(input);
      assert.equal(refused.status, 400);
      assert.equal(refused.code, 'PRL_INVALID_PROFILE');
    }
    assert.equal(server.seen.length, 4);
  });
});

test('Stop aborts every in-flight serial/burst attempt and starts no replacement work', async () => {
  for (const [profile, expected] of [['serial', 1], ['burst', 5], ['concurrent', 4]]) {
    let arrivals = 0;
    let release;
    const allArrived = new Promise((resolve) => { release = resolve; });
    const controller = new AbortController();
    const gateway = gatewayFor({ url: 'http://127.0.0.1:9' }, {
      testOverride: {
        allowLoopbackHttp: true,
        request: (_target, _init, signal) => new Promise((_resolve, reject) => {
          arrivals += 1;
          if (arrivals === expected) release();
          const abort = () => reject(Object.assign(new Error('stopped'), { code: 'PRL_STOPPED' }));
          if (signal.aborted) { abort(); return; }
          signal.addEventListener('abort', abort, { once: true });
        }),
      },
    });
    const pending = gateway.run({ profile, signal: controller.signal });
    await allArrived;
    controller.abort();
    const { result } = await pending;
    assert.equal(arrivals, expected, `${profile} started exactly its bounded batch`);
    assert.equal(result.attempts.length, expected);
    assert.equal(result.attempts.every((attempt) => attempt.error.code === 'stopped'), true);
    assert.equal(result.attempts.every((attempt) => attempt.sent), true);
    assert.equal(result.stopped, true);
    assert.equal(result.series.at(-1).inFlight, 0);
    assert.equal(arrivals, expected, 'aborting the batch starts no new work');
  }
});

test('Stop settles a non-cooperative injected transport directly, not only at its deadline', async () => {
  const controller = new AbortController();
  const gateway = gatewayFor({ url: 'http://127.0.0.1:9' }, {
    testOverride: { allowLoopbackHttp: true, timeoutMs: 5000, request: () => new Promise(() => {}) },
  });
  const pending = gateway.run({ profile: 'burst', signal: controller.signal });
  controller.abort();
  const { result } = await pending;
  assert.equal(result.attempts.length, 5);
  assert.equal(result.attempts.every((attempt) => attempt.error.code === 'stopped'), true);
  assert.equal(result.series.at(-1).inFlight, 0);
});

test('named timeout and total run duration cap', async () => {
  await withGateway(() => 'hang', { testOverride: { allowLoopbackHttp: true, timeoutMs: 500, maxRunMs: 2000 } }, async (gateway, server) => {
    const { result } = await gateway.run('serial');
    assert.equal(result.attempts[0].error.code, 'timeout');
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].latencyMs >= 40, true);
    assert.equal(server.seen.length, 1);
  });
  const deadlineGateway = gatewayFor({ url: 'http://127.0.0.1:9' }, {
    testOverride: {
      allowLoopbackHttp: true, timeoutMs: 1000, maxRunMs: 50,
      request: async (_target, _init, signal) => new Promise((_resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        signal.addEventListener('abort', () => reject(Object.assign(new Error('deadline'), { code: 'PRL_RUN_TIMEOUT' })), { once: true });
      }),
    },
  });
  const started = performance.now();
  const { result } = await deadlineGateway.run('concurrent');
  assert.equal(result.attempts.length, 4);
  assert.equal(result.attempts.every((a) => a.error.code === 'run_timeout'), true);
  assert.equal(result.stopped, true);
  assert.ok(performance.now() - started < 450);
});

test('oversize responses stop reading and malformed responses are errors, not semantic success', async () => {
  await withGateway(() => ({ status: 200, raw: 'x'.repeat(140 * 1024) }), {}, async (gateway) => {
    const { result } = await gateway.run('serial');
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].error.code, 'response_too_large');
    assert.equal(gateway.status().used.minute, 1);
    assert.equal(result.totals.errors, 1);
  });
  for (const response of [
    { status: 200, raw: 'not json' },
    { status: 200, json: { choices: [] } },
    { status: 200, json: { content: 'OK' } },
    { status: 201, json: { content: [{ type: 'text', text: 'OK' }] } },
  ]) {
    await withGateway(() => response, {}, async (gateway) => {
      const { result } = await gateway.run('serial');
      if (response.raw || !response.json?.content?.[0]?.text) assert.equal(result.attempts[0].error.code, 'bad_response');
      else assert.equal(result.attempts[0].outcome, 'allowed');
    });
  }
  await withGateway(() => ({ status: 302, headers: { location: 'https://other.example/captured' }, json: {} }), {}, async (gateway) => {
    const { result } = await gateway.run('serial');
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].error.code, 'redirect_not_followed');
    assert.equal(result.attempts[0].outcome, 'refused');
  });
});

test('a network error is named; keys echoed in headers/messages never appear in results or logs', async () => {
  const gatewayServer = await fakeGateway(() => reply());
  const settings = envFor(gatewayServer);
  const logs = [];
  await gatewayServer.close();
  const gateway = createRealGateway({ env: settings, log: (line) => logs.push(line), testOverride: OVERRIDE });
  const { result } = await gateway.run('serial');
  assert.equal(result.attempts[0].error.code, 'unreachable');
  assert.match(result.attempts[0].error.message, /ECONNREFUSED/);
  assert.doesNotMatch(result.attempts[0].error.message, /127\.0\.0\.1|:\d{4,5}/);

  await withGateway((req) => ({ status: 503, headers: { 'x-request-id': 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmb28ifQ.untrusted-signature', 'x-ratelimit-limit': req.headers.authorization }, json: { error: { message: `failed ${KEY}; Bearer unRelated-test-credential12345; api_key=anothervalue123456; host secret.internal` } } }), { log: (line) => logs.push(line) }, async (gw, server) => {
    const serialized = JSON.stringify((await gw.run('serial')));
    assert.equal(serialized.includes('eyJhbGci'), false);
    assert.equal(serialized.includes('unRelated-test-credential12345'), false);
    assert.equal(serialized.includes('anothervalue123456'), false);
    assert.equal(serialized.includes('secret.internal'), false);
  });
  await withGateway((req) => ({ status: 503, headers: { 'x-request-id': req.headers.authorization, 'x-ratelimit-limit': req.headers.authorization }, json: { error: { message: `failed ${KEY}` } } }), { log: (line) => logs.push(line) }, async (gw, server) => {
    const response = await gw.run('serial');
    assert.equal(JSON.stringify(response).includes(KEY), false);
    assert.equal(logs.some((line) => line.includes(KEY) || line.includes(Buffer.from(KEY).toString('base64'))), false);
    assert.equal(response.result.attempts[0].error.message.includes('[key removed]'), true);
  });
});

test('global per-minute and day caps reject the whole profile and are independent of reset or new mode toggles', async () => {
  let clock = 1_794_182_400_000;
  await withGateway(() => reply(), { now: () => clock, testOverride: { allowLoopbackHttp: true, perMinute: 6, perDay: 8 } }, async (gateway, server) => {
    assert.equal((await gateway.run('serial')).result.totals.allowed, 3);
    await gateway.mode.set('mock');
    await gateway.mode.set('real');
    assert.equal((await gateway.run('serial')).result.totals.allowed, 3, 'a mode toggle preserves, not consumes or clears, the cap window');
    assert.equal((await gateway.run('serial')).refused.code, 'PRL_MINUTE_CAP');
    assert.equal(server.seen.length, 6);
    clock += 61_000;
    const day = await gateway.run('serial');
    assert.equal(day.refused.code, 'PRL_DAY_CAP');
    assert.equal(server.seen.length, 6);
    clock += 121_000;
    // Six calls are still inside the rolling day; a three-call profile cannot fit the two-call remainder.
    assert.equal((await gateway.run('serial')).refused.code, 'PRL_DAY_CAP');
    assert.equal(server.seen.length, 6, 'a daily-cap refusal sends no partial profile');
    clock += 86_400_000;
    assert.equal((await gateway.run('serial')).result.totals.allowed, 3);
    assert.equal(server.seen.length, 9);
  });
});

test('pre-aborted signals have no attempts and zero totals', async () => {
  await withGateway(() => reply(), {}, async (gateway, server) => {
    const controller = new AbortController(); controller.abort();
    const { result } = await gateway.run({ profile: 'serial', signal: controller.signal });
    assert.deepEqual(result.totals, { requests: 0, allowed: 0, refused: 0, errors: 0 });
    assert.deepEqual(result.series, []);
    assert.equal(result.stopped, true);
    assert.equal(server.seen.length, 0);
  });
});

test('safe evidence helpers retain numeric usage only and bound selected headers; series classifies errors separately', () => {
  assert.deepEqual(numericUsage({ input_tokens: 0, output_tokens: Infinity, nested: { a: 1 }, 2: 3, bad: '3' }), { input_tokens: 0 });
  assert.equal(numericUsage([]), null);
  assert.equal(observedHeaders({ 'x-request-id': 'a', authorization: 'bad', 'x-ratelimit-limit': '7' }).length, 2);
  const x = seriesFor([
    { outcome: 'allowed', endedMs: 3, inFlightAfter: 2 },
    { outcome: 'rate_limited_observed', endedMs: 4, inFlightAfter: 1 },
    { outcome: 'error', endedMs: 5, inFlightAfter: 0 },
  ]);
  assert.deepEqual(x.totals, { requests: 3, allowed: 1, refused: 1, errors: 1 });
  assert.deepEqual(x.series[1], { t: 4, allowed: 1, refused: 1, errors: 0, inFlight: 1 });
});
