// Real transport evidence: no external network, credentials or inferred gateway response.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRealRunRecord, realEvents } from '../src/realObservability.js';
import { assertRunObservability, LAYERS } from '../src/runObservability.js';

const startedAt = '2026-11-09T00:00:00.000Z';
const endedAt = '2026-11-09T00:00:00.050Z';
const attempt = (part) => ({
  n: 1, at: startedAt, endedAt, sent: true, status: null, latencyMs: 50,
  outcome: 'error', error: { code: 'timeout', message: 'local deadline' }, headers: [], ...part,
});
const resultFor = (...attempts) => ({ startedAt, endedAt, durationMs: 50, attempts });

async function recordFor(...attempts) {
  return buildRealRunRecord({ runId: 'real-test', result: resultFor(...attempts) });
}

test('timeout, abort, DNS-policy and unreachable outcomes produce no gateway response row', async () => {
  for (const [code, outcome] of [['timeout', 'error'], ['stopped', 'error'], ['private_address', 'error'], ['unreachable', 'error'], ['run_timeout', 'error']]) {
    const record = await recordFor(attempt({ error: { code, message: 'local outcome' }, outcome }));
    assert.deepEqual(assertRunObservability(record), []);
    assert.deepEqual(LAYERS, Object.keys(record.coverage), 'all six layers remain represented');
    assert.equal(record.coverage.gateway, 'not-logged');
    assert.equal(record.rows.filter((row) => row.layer === 'gateway' && row.origin === 'response').length, 0, 'no gateway response is invented');
    assert.equal(record.rows.some((row) => row.message.includes('observed reply')), false);
    const gateway = record.rows.find((row) => row.layer === 'gateway');
    assert.equal(gateway.origin, 'not-logged');
    assert.equal(gateway.outcome, 'info');
    assert.match(gateway.message, new RegExp(code));
    assert.match(gateway.message, /no HTTP response was received/i);
    assert.match(record.reasons.gateway, /local transport outcome/i);
    assert.equal(await Promise.resolve(realEvents('real-test', resultFor(attempt({ error: { code } })))).then((events) => events.length), 0);
  }
});

test('an HTTP response and local outcomes remain distinct within the same gateway layer', async () => {
  const record = await recordFor(
    attempt({ n: 1, status: 503, outcome: 'refused', error: { code: 'gateway_refused', message: 'HTTP refusal' } }),
    attempt({ n: 2, status: null, error: { code: 'timeout', message: 'local deadline' } }),
  );
  assert.deepEqual(assertRunObservability(record), []);
  const response = record.rows.find((row) => row.layer === 'gateway' && row.origin === 'response');
  assert.equal(response.detail.status, 503);
  assert.equal(record.rows.filter((row) => row.layer === 'gateway' && row.origin === 'response').length, 1, 'only the HTTP status yields an API-response row');
  assert.equal(record.coverage.gateway, 'response');
  assert.match(record.rows.find((row) => row.layer === 'gateway').detail.localOutcomes.join(' '), /Attempt 2: timeout/);
  assert.match(record.rows.find((row) => row.layer === 'gateway').detail.localOutcomes.join(' '), /no HTTP response was received/);
});

test('a malformed body is an informational response to the HTTP status that was actually received', async () => {
  const record = await recordFor(attempt({ status: 200, error: { code: 'bad_response', message: 'not a Messages answer' } }));
  assert.deepEqual(assertRunObservability(record), []);
  const gateway = record.rows.find((row) => row.layer === 'gateway');
  assert.equal(gateway.origin, 'response');
  assert.equal(gateway.outcome, 'info');
  assert.equal(gateway.detail.status, 200);
  assert.match(gateway.message, /HTTP 200.*HTTP response received/);
  assert.equal(gateway.message.includes('observed reply'), false);
  assert.equal(record.coverage.gateway, 'response');
  assert.equal(record.summary.allowed, 0);
});

test('a scrubbed real response still produces a valid observability record', async () => {
  const gateway = (await import('../src/realGateway.js')).createRealGateway({
    env: { PRL_LLM_GATEWAY_URL: 'http://127.0.0.1:17838', PRL_LLM_VIRTUAL_KEY: 'synthetic-only', PRL_LLM_MODEL: 'loopback' },
    testOverride: { allowLoopbackHttp: true, request: async () => ({ status: 429, headers: { 'retry-after': '2' }, text: JSON.stringify({ error: { message: 'Synthetic refusal' } }) }) },
  });
  const outcome = await gateway.run('serial');
  const record = await buildRealRunRecord({ runId: 'real-record', result: outcome.result });
  assert.deepEqual(assertRunObservability(record), []);
  assert.equal(outcome.result.attempts.length, 1, 'serial stops after its first non-allowed response');
  assert.equal(record.rows.filter((row) => row.layer === 'gateway' && row.origin === 'response').length, 1);
});

test('HTTP 401 and 403 response rows name only the observed status and refusal', async () => {
  for (const status of [401, 403]) {
    const record = await recordFor(attempt({ status, outcome: 'refused', error: { code: 'gateway_refused', message: 'HTTP refusal' } }));
    assert.deepEqual(assertRunObservability(record), []);
    const gateway = record.rows.find((row) => row.layer === 'gateway');
    assert.equal(gateway.origin, 'response');
    assert.equal(gateway.outcome, 'refused');
    assert.equal(gateway.detail.status, status);
    assert.equal(JSON.stringify(record).includes('key_rejected'), false);
  }
});
