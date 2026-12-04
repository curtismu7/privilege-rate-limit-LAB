import { installNetguard } from './netguard.js';
import { createApp, startHttpServer } from './app.js';
import { allPassed } from './doctor.js';
import { runChecks } from './checks.js';
import { allowedExtraHosts, assertBindAllowed, bindHost, resolvePort } from './safety.js';

// Zero real outbound: install before anything else can open a socket.
const guard = installNetguard();

try { allowedExtraHosts(process.env); } catch (e) { console.error(`[privilege-rate-limit-lab] refusing to start: ${e.message}`); process.exit(1); }
const checks = runChecks();
if (!allPassed(checks)) {
  for (const c of checks.filter((x) => x.level === 'fail')) console.error(`[privilege-rate-limit-lab] refusing to start: ${c.id}: ${c.detail}`);
  process.exit(1);
}
const host = assertBindAllowed(bindHost(), process.env);
const app = createApp({ netguard: guard });
const { url } = await startHttpServer({ port: resolvePort(), host, app });
console.log(`[privilege-rate-limit-lab] API at ${url}api/ (Mock offline; Real through PRL_LLM_GATEWAY_URL and PRL_LLM_VIRTUAL_KEY only; bound to ${host}; port 7837 is PROVISIONAL, not claimed yet)`);
console.log(`[privilege-rate-limit-lab] health: ${url}api/health`);
