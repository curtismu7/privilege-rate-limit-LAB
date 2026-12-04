// Preflight: the same checks GET /api/health reports from (one per scenario, with its expected result), plus the netguard self-test,
// a real pass through the HTTP API on a throwaway loopback port, and whether the lab's port is free. Prints only pass/fail lines.
// Exit 1 on failure.
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (p) => import(pathToFileURL(path.join(root, p)));
const { installNetguard, netguardSelfTest } = await load('server/src/netguard.js');
const guard = installNetguard();

const { runChecks } = await load('server/src/checks.js');
let failed = 0;
const report = (level, name, detail) => { if (level === 'fail') failed++; console.log(`${level.toUpperCase().padEnd(4)}  ${name}: ${detail}`); };
for (const c of runChecks()) report(c.level, c.id, c.detail);

const self = await netguardSelfTest();
report(self.ok ? 'pass' : 'fail', 'netguard-self-test', self.ok ? `${self.blocked} outbound attempts were refused and recorded` : self.detail);

try {
  const { createApp, startHttpServer } = await load('server/src/app.js');
  const { SCENARIOS } = await load('server/src/scenarios.js');
  const app = createApp({ log: () => {} }); // the doctor prints only pass and fail lines
  const { server, url } = await startHttpServer({ port: 0, host: '127.0.0.1', app });
  try {
    const base = url.replace(/\/$/, '');
    const h = { 'content-type': 'application/json', origin: base };
    const post = async (p, body) => { const r = await fetch(`${base}${p}`, { method: 'POST', headers: h, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() }; };
    const health = await (await fetch(`${base}/api/health`)).json();
    report(health.schema === 'demo-health/1' ? 'pass' : 'fail', 'http-health', `schema ${health.schema}`);
    const info = await (await fetch(`${base}/api/info`)).json();
    report(info.source === 'mock' && info.realAvailable === false ? 'pass' : 'fail', 'http-info', 'mock, Real not available');
    const live = await post('/api/mode', { source: 'live' });
    report(live.status === 400 && live.json.error === 'PRL_BAD_SOURCE' ? 'pass' : 'fail', 'http-mode', `an unknown mode is refused (${live.status})`);
    const real = await post('/api/mode', { source: 'real' });
    report(real.status === 409 && real.json.error === 'PRL_REAL_NOT_AVAILABLE' ? 'pass' : 'fail', 'http-real-unavailable', `unconfigured Real is refused (${real.status})`);
    for (const sc of SCENARIOS) {
      const r = await post(`/api/scenario/${sc.id}`);
      report(r.status === 200 && r.json.ok ? 'pass' : 'fail', `http-scenario:${sc.id}`, `${r.json.checks?.length ?? 0} expected results through the API`);
    }
    const bad = await post('/api/run', { engine: 'bucket', config: { capacity: 0, refillPerSec: 1 }, profile: { phases: [{ type: 'idle', durationMs: 10 }] } });
    report(bad.status === 400 && bad.json.error === 'invalid_config' ? 'pass' : 'fail', 'http-bad-config', 'a zero limit is refused with a named error');
    const reset = await post('/api/reset');
    report(reset.json.reset === 'ok' ? 'pass' : 'fail', 'http-reset', `cleared ${reset.json.cleared} runs`);
  } finally { await new Promise((res) => server.close(res)); }
} catch (e) { report('fail', 'http-cycle', `the HTTP pass could not run: ${String(e.message).slice(0, 100)}`); }

report(guard.attempts.length === 0 ? 'pass' : 'fail', 'zero-outbound', `${guard.attempts.length} real outbound attempts during the doctor run`);

const port = Number(process.env.PORT) || 7837;
await new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', (e) => { report('fail', 'port-free', `${port} is not free (${e.code})`); resolve(); });
  s.listen(port, '127.0.0.1', () => s.close(() => { report('pass', 'port-free', `${port} is free (7837 is PROVISIONAL, not claimed yet)`); resolve(); }));
});
process.exit(failed ? 1 : 0);
