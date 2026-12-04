// Real-run record construction. Wall-clock values come only from genuine transport measurements; the Mock engines never import this module.
import { createRunObservability, LAYERS } from './runObservability.js';

const endedFor = (result) => {
  if (typeof result.endedAt === 'string') return result.endedAt;
  return new Date(Date.parse(result.startedAt) + (result.durationMs || 0)).toISOString();
};

const WHY = {
  person: 'This lab has no sign-in.', agent: 'This lab has no token exchange.', authorize: 'This lab has no Authorize decision.',
  privilege: 'The lab reads no product logs. A gateway reply is not evidence of an internal Privilege policy or rate-limit decision.',
  gateway: 'No request reached the gateway in this run.', resource: 'This lab has no MCP or A2A server behind the gateway.',
};
export function realEvents(runId, result) {
  return (result.attempts || []).filter((a) => Number.isInteger(a.status) && a.status >= 100 && a.status <= 599).map((a, n) => ({
    at: a.endedAt || a.at || result.startedAt, t: n, actor: 'gateway-probe', runId, outcome: a.outcome === 'allowed' ? 'allowed' : (a.outcome === 'rate_limited_observed' || a.outcome === 'refused' ? 'refused' : 'info'),
    code: a.outcome || a.error?.code || 'observed', message: `gateway-probe: HTTP ${a.status} (${a.outcome || 'observed'}; HTTP response received)`,
    detail: { status: a.status, latencyMs: a.latencyMs ?? null, retryAfter: a.headers?.find((h) => h.name.toLowerCase() === 'retry-after')?.value ?? null },
  }));
}
export function buildRealRunRecord({ runId, result }) {
  const events = realEvents(runId, result);
  const localOutcomes = (result.attempts || []).filter((a) => !Number.isInteger(a.status) || a.status < 100 || a.status > 599)
    .map((a) => `Attempt ${a.n}: ${a.error?.code || a.outcome || 'no_response'}; no HTTP response was received`);
  const gatewayReason = localOutcomes.length
    ? `Local transport outcome, not a gateway reply or product log: ${localOutcomes.join('; ')}.`
    : WHY.gateway;
  const layers = LAYERS.map((layer) => ({
    layer, products: [], reason: layer === 'gateway' ? gatewayReason : WHY[layer],
    responses: layer === 'gateway' ? events.map((e, n) => ({
      at: e.at, outcome: e.outcome, message: e.message,
      // The shared collector omits a layer reason when responses exist. Retain mixed-run local failures as separate detail on a real reply, never as synthetic API-response rows.
      detail: n === 0 && localOutcomes.length ? { ...e.detail, localOutcomes } : e.detail,
    })) : [],
  }));
  return createRunObservability({ clock: () => 0 }).collectRun({ runId, startedAt: result.startedAt, endedAt: endedFor(result), source: 'real', layers });
}
