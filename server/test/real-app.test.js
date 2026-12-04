import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, startHttpServer } from '../src/app.js';
import { assertRunObservability } from '../src/runObservability.js';

const RESULT = () => ({ source: 'real', profile: 'burst', startedAt: '2026-12-03T10:00:00.000Z', durationMs: 15, endedAt: '2026-12-03T10:00:00.015Z', attempts: [{ at: '2026-12-03T10:00:00.015Z', outcome: 'rate_limited_observed', status: 429, latencyMs: 15, headers: [{ name: 'retry-after', value: '2' }] }], totals: { requests: 1, allowed: 0, refused: 1, errors: 0 } });

async function fixture(mode = 'mock') {
  const gateway = {
    current: mode,
    mode: { get: () => gateway.current, set: (next) => { gateway.current = next; return { ok: true }; } },
    available: () => true, reason: () => null, allowedHost: () => null,
    status: () => ({ available: true, limits: { perMinute: 10, perDay: 20 } }),
    run: async ({ signal }) => { if (signal.aborted) throw new Error('caller aborted'); return { result: RESULT() }; },
  };
  const { server, url } = await startHttpServer({ port: 0, host: '127.0.0.1', app: createApp({ env: {}, realGateway: gateway }) });
  const base = url.replace(/\/$/, '');
  const post = (p, body, workspace = 'default') => fetch(`${base}${p}`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json', 'x-workspace': workspace }, body: JSON.stringify(body) });
  return { gateway, server, base, post, close: () => new Promise((r) => server.close(r)) };
}

test('real mode change is server-gated and the real route takes only a named bounded profile', async () => {
  const f = await fixture();
  try {
    let r = await f.post('/api/real/run', { profile: 'burst' });
    assert.equal(r.status, 409); assert.equal((await r.json()).error, 'real_mode_required');
    for (const body of [{ profile: 'unlimited' }, { profile: 'burst', attempts: 99 }, {}]) assert.equal((await f.post('/api/real/run', body)).status, 400);
    assert.equal((await (await fetch(`${f.base}/api/health`)).json()).mode, 'mock-only');
    await f.post('/api/mode', { source: 'real' });
    assert.equal((await (await fetch(`${f.base}/api/health`)).json()).mode, undefined);
    r = await f.post('/api/real/run', { profile: 'burst' });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.attempts[0].outcome, 'rate_limited_observed');
    assert.equal(body.record.source, 'real');
    assert.equal(body.record.rows[0].origin, 'response');
    assert.equal(body.record.rows[0].outcome, 'refused');
    assert.equal(body.record.summary.refused, 1);
    assert.deepEqual(assertRunObservability(body.record), []);
    assert.equal(body.record.rows.some((x) => /Redis/.test(x.message)), false);
    const obs = await (await fetch(`${f.base}/api/observability`)).json();
    assert.equal(obs.record.source, 'real');
    await f.post('/api/mode', { source: 'mock' });
    const inMock = await (await fetch(`${f.base}/api/observability`)).json();
    assert.equal(inMock.record, null);
    await f.post('/api/mode', { source: 'real' });
    f.gateway.current = 'mock';
    // A Mock record is stored under its own mode and cannot surface in Real.
    f.gateway.mode.set = (next) => { f.gateway.current = next; return { ok: true }; };
    await f.post('/api/scenario/refusal-recorded');
    const mockRecord = await (await fetch(`${f.base}/api/observability`)).json();
    assert.equal(mockRecord.record.source, 'mock');
    await f.post('/api/mode', { source: 'real' });
    const backInReal = await (await fetch(`${f.base}/api/observability`)).json();
    assert.equal(backInReal.record, null);
    assert.equal(backInReal.run, null);
  } finally { await f.close(); }
});

test('stop aborts only its own workspace and explains in-flight requests cannot be unsent', async () => {
  const f = await fixture('real');
  let seenSignal;
  let release;
  f.gateway.run = ({ signal }) => {
    seenSignal = signal;
    return new Promise((resolve) => { release = () => resolve({ result: RESULT() }); });
  };
  try {
    const pending = f.post('/api/real/run', { profile: 'serial' }, 'workspace-a');
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    const other = await f.post('/api/real/stop', {}, 'workspace-b');
    assert.equal(other.status, 409);
    assert.equal((await other.json()).error, 'no_active_run');
    assert.equal(seenSignal.aborted, false, 'another workspace cannot stop this in-flight run');
    await f.post('/api/real/stop', {}, 'workspace-a');
    assert.equal(seenSignal.aborted, true, 'the owning workspace stop reaches the active signal');
    release();
    assert.equal((await pending).status, 200, 'the gateway decides what a stopped in-flight request returns');
  } finally { await f.close(); }
});

test('a rejected overlap cannot replace or abort the owner run through a later reset', async () => {
  const f = await fixture('real');
  const signals = [];
  let finish;
  f.gateway.run = ({ signal }) => {
    signals.push(signal);
    if (signals.length > 1) return Promise.resolve({ refused: { status: 429, code: 'PRL_BUSY', message: 'Another run is active.' } });
    return new Promise((resolve) => { finish = () => resolve({ result: RESULT() }); });
  };
  try {
    const pending = f.post('/api/real/run', { profile: 'burst' }, 'workspace-a');
    while (!finish) await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await f.post('/api/real/run', { profile: 'serial' }, 'workspace-b')).status, 429);
    await f.post('/api/reset', {}, 'workspace-b');
    assert.equal(signals[0].aborted, false);
    finish();
    assert.equal((await pending).status, 200);
  } finally { await f.close(); }
});

test('a same-workspace rejected overlap cannot turn a later Stop against its own rejected signal', async () => {
  const f = await fixture('real');
  const signals = [];
  let finish;
  f.gateway.run = ({ signal }) => {
    signals.push(signal);
    if (signals.length > 1) return Promise.resolve({ refused: { status: 429, code: 'PRL_BUSY', message: 'Another run is active.' } });
    return new Promise((resolve) => { finish = () => resolve({ result: RESULT() }); });
  };
  try {
    const pending = f.post('/api/real/run', { profile: 'burst' }, 'workspace-a');
    while (!finish) await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await f.post('/api/real/run', { profile: 'serial' }, 'workspace-a')).status, 429);
    await f.post('/api/real/stop', {}, 'workspace-a');
    assert.equal(signals[0].aborted, true);
    assert.equal(signals[1].aborted, false, 'the rejected request never owned cancellation');
    finish();
    assert.equal((await pending).status, 200);
  } finally { await f.close(); }
});

test('a refused or failed run cannot leave a controller that Stop later aborts', async () => {
  const f = await fixture('real');
  let resolve;
  const other = f.gateway.run;
  f.gateway.run = async () => ({ refused: { status: 429, code: 'PRL_MINUTE_CAP', message: 'The conservative cap is already in use.' } });
  try {
    const refused = await f.post('/api/real/run', { profile: 'serial' }, 'workspace-b');
    assert.equal(refused.status, 429);
    f.gateway.run = ({ signal }) => { resolve = () => signal.aborted; return other({ signal }); };
    await f.post('/api/real/stop', {}, 'workspace-b');
    await f.post('/api/real/run', { profile: 'serial' }, 'workspace-b');
    assert.equal(resolve(), false, 'a stale pre-aborted controller must not poison the next run');
  } finally { await f.close(); }
});

test('Reset aborts the run and a late result cannot recreate cleared observability state', async () => {
  const f = await fixture('real');
  let finish;
  let seenSignal;
  f.gateway.run = ({ signal }) => {
    seenSignal = signal;
    return new Promise((resolve) => { finish = () => resolve({ result: RESULT() }); });
  };
  try {
    const pending = f.post('/api/real/run', { profile: 'burst' });
    while (!finish) await new Promise((resolve) => setImmediate(resolve));
    const reset = await f.post('/api/reset', {});
    assert.equal(reset.status, 200);
    assert.equal(seenSignal.aborted, true);
    finish();
    const late = await pending;
    assert.equal(late.status, 409);
    assert.equal((await late.json()).error, 'run_reset');
    const obs = await (await fetch(`${f.base}/api/observability`)).json();
    assert.equal(obs.record, null);
  } finally { await f.close(); }
});
