# Real Privilege rate-limit measurement spec

**Status:** agreed 2026-12-03  **Owner:** Curtis Muir  **Tier:** Demo (Tier 2)

## Goal
Add a bounded read-only traffic measurement lane against the owner's configured Privilege LLM gateway. Real means gateway results; Redis topology, exact bucket parameters and any refusal origin not reported by the gateway remain unknown.

## Acceptance criteria
1. `PRL_LLM_GATEWAY_URL`, `PRL_LLM_VIRTUAL_KEY` and optional model configure Real. Mode defaults Real only when valid; strict mode toggle otherwise returns 409 with setup guidance.
2. The visitor selects small explicit serial/burst/concurrency profiles with conservative caps. Real performs a cheap bounded request per attempt, records actual statuses/latencies/tokens and preserves request order.
3. A 429 is reported as `rate_limited_observed`, never assumed to originate at a key, app, provider or Redis limit unless the gateway says so. A non-429 refusal is never interpreted as rate limiting.
4. The graph shows observed allowed/refused/errors/in-flight over wall time and the table quotes `Retry-After`, selected limit headers and response request IDs. No fabricated refill bucket or shared-cluster conclusion.
5. Real independent profile runs cannot exceed max attempts, concurrency, length, request/response sizes, or total duration. Stop button/reset prevents new requests but cannot unsend existing ones.
6. Existing simulated engines and their open-question cards stay separate; Mock is fully offline.

## Unhappy paths
Configuration missing or malformed, gateway key refused, timeouts, provider errors, accurate 429 with Retry-After, 2xx with unexpected body, overall cap, concurrent run rejected, callbacks landing after reset ignored.

## Out of scope
Local Redis, real MCP/A2A applications, asserting distributed limits across an unavailable cluster, timeout-triggered fallback, modifying tenant rate policies, continuing traffic after authorization refusal, public load testing.

## Protected / must not break
Only configured public HTTPS origin and Anthropic lane, no redirects, DNS/SSRF checks, write-only key, per-run attempt/concurrency/global day caps, Loopback Host/origin rules, existing doctor scenarios and UI standard.

## Verification plan
Local-loopback fake gateway for deterministic status sequences and concurrency observations; server/web/scripts suites via air-test; conservative browser flow; independent diff review; owner-run small live test required before any claim of product compatibility.
