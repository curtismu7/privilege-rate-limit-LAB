// The only fields a measurement may expose are fields actually observed in the gateway response.
import { Buffer } from 'node:buffer';
import { createMasker } from './runObservability.js';

const { mask: maskText } = createMasker();

export const PROFILES = Object.freeze({ serial: 3, burst: 5, concurrent: 4 });

const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const ID_HEADERS = new Set(['x-request-id', 'request-id', 'x-correlation-id', 'x-amzn-requestid', 'x-amz-request-id']);
const RATE_HEADERS = new Set(['retry-after', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-ratelimit-reset-after', 'ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset', 'ratelimit-reset-after']);
const HEADER_NAME = /^[a-z0-9!#$%&'*+.^_`|~-]{1,80}$/;

export function headerAllowed(name) {
  const lower = String(name).toLowerCase();
  return ID_HEADERS.has(lower) || RATE_HEADERS.has(lower);
}

export function scrub(value, limit, secret = '') {
  let text = String(value ?? '');
  if (secret) text = text.split(secret).join('[key removed]');
  // The encoded form cannot be sent in an HTTP header value, but never quote it if an error or fake contains one.
  if (secret) text = text.split(Buffer.from(secret).toString('base64')).join('[key removed]');
  text = maskText(text.replace(HIDDEN, '?'));
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

export function observedHeaders(rawHeaders, { secret, maxHeaders = 16, valueChars = 240 } = {}) {
  return Object.entries(rawHeaders ?? {})
    .filter(([name]) => headerAllowed(name) && HEADER_NAME.test(name.toLowerCase()))
    .slice(0, maxHeaders)
    .map(([name, value]) => ({ name: name.toLowerCase(), value: scrub(Array.isArray(value) ? value.join(', ') : value, valueChars, secret) }));
}

export function numericUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const usage = {};
  for (const [name, value] of Object.entries(raw)) {
    if (Object.keys(usage).length >= 16) break;
    if (/^[a-z][a-z0-9_]{0,39}$/.test(name) && typeof value === 'number' && Number.isFinite(value)) usage[name] = value;
  }
  return Object.keys(usage).length ? usage : null;
}

// A proper Messages-shaped answer is required, but its text has no generic success meaning.
export function isMessagesResponse(json) {
  return Boolean(json && typeof json === 'object' && !Array.isArray(json)
    && Array.isArray(json.content)
    && json.content.some((block) => block && block.type === 'text' && typeof block.text === 'string'));
}

export function responseMessage(json, text) {
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    const message = json.error?.message ?? json.message;
    if (typeof message === 'string') return message;
    return '';
  }
  return String(text ?? '');
}

// One tick per completed attempt. t is measured latency, never the injected wall clock; request order is restored by run().
export function seriesFor(attempts) {
  const totals = { requests: attempts.length, allowed: 0, refused: 0, errors: 0 };
  const raw = [];
  const ordered = [...attempts].sort((a, b) => (a._endedMs ?? a.endedMs ?? a.latencyMs ?? 0) - (b._endedMs ?? b.endedMs ?? b.latencyMs ?? 0));
  for (const attempt of ordered) {
    if (attempt.outcome === 'allowed') totals.allowed += 1;
    else if (attempt.outcome === 'refused' || attempt.outcome === 'rate_limited_observed') totals.refused += 1;
    else totals.errors += 1;
    raw.push({
      t: Math.max(0, Math.round(attempt._endedMs ?? attempt.endedMs ?? attempt.latencyMs ?? 0)),
      allowed: totals.allowed,
      refused: totals.refused,
      errors: totals.errors,
      inFlight: Number.isInteger(attempt._inFlightAfter) ? attempt._inFlightAfter : (Number.isInteger(attempt.inFlightAfter) ? attempt.inFlightAfter : 0),
    });
  }
  // HTTP completions may arrive in the same clock millisecond: ticks still follow closure order, not request-id order.
  return { totals, series: raw };
}

export function secretFree(value) {
  for (const [name, item] of Object.entries(value)) {
    if (/key|secret|credential|authorization/i.test(name)) return false;
    if (item && typeof item === 'object' && !secretFree(item)) return false;
  }
  return true;
}
