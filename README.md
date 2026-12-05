# privilege-rate-limit-LAB

**Tier: Demo.** Status: step 2 of 3 (core engines and API, the web UI, presenter mode, talk track, content pack, Docker). Step 3 (shelf registry entry, proxy route, submodule pin, release, port claim) is owner-gated and not done.

A lab for the rate-limit features in the 2026-11-21 Privilege release notes: a **continuously refilling request bucket**, an **in-flight cap for LLM calls**, limits **shared across the gateway cluster through Redis**, and **app-wide RPM and max-concurrent caps for MCP and A2A apps**. Mock runs every scenario on a lab clock (virtual milliseconds, no timers, no real traffic), so every scenario gives the same answer every time.

## What is simulated
The scenario engines. In Mock there is no gateway, no Redis, no LLM provider and no network call (a netguard with a self-test refuses any outbound attempt). Only the four features above are sourced, and only from the release notes. Everything else is **UNVERIFIED (lab model)**: units and parameters, RPM as "a bucket of N refilling N per minute", the order in which key and app caps are checked, what a client receives when refused (status, Retry-After, body), and what happens when Redis is down.

Two things this lab deliberately does **not** do: it shows **no opinion** on whether a rate-limit refusal can trigger model fallback (an open question, never a fallback call), and it has **no baseline-jump detector** (spike protection is shown only as the bucket's burst behaviour; a detector is not in the release notes).

## Real gateway measurement
Real is a separate, bounded measurement against the owner-configured **Privilege LLM gateway**, not a local Redis implementation and not a product-log reader.

1. Put these values in this lab's own `.env` for Compose, or export them for a host run. Never put them in the browser or commit them: `PRL_LLM_GATEWAY_URL` (one public HTTPS gateway origin or base path), `PRL_LLM_VIRTUAL_KEY` (an authorized, LLM-scoped virtual key), and optionally `PRL_LLM_MODEL`.
2. Start the lab and switch to Real. With no valid configuration the lab remains Mock and the toggle explains which setting is missing or malformed.
3. On **Real gateway**, choose one profile: serial (at most 3 attempts), burst (at most 5), or concurrent (at most 4). These are actual, potentially billable Anthropic Messages requests with `max_tokens: 16`. Other status codes and transport errors are reported; they are not converted into simulated successes.

The lab sends only to the configured Anthropic Messages lane. It does not follow redirects, accepts only bounded responses, checks DNS results to prevent private-address connections, and keeps the key server-side. Stop prevents later serial/burst work but cannot unsend an in-flight request. The global caps are 6 attempts per rolling minute and 30 per rolling 24 hours; a profile is refused before sending if it cannot fit. Reset does not clear these caps.

A 429 is reported as `rate_limited_observed`, with only selected observed response headers (`Retry-After`, selected rate-limit headers and response/request IDs). It does **not** establish a key, app, provider or Redis origin. A non-429 refusal is not presented as rate limiting. Actual tenant compatibility still needs an owner-run live measurement; loopback tests are not proof of that compatibility.

## Scenarios (data, each with an expected result, each tested and checked by `npm run doctor`)
`burst-drains-and-refills`, `bucket-vs-fixed-window`, `inflight-refuses-at-low-rate`, `cluster-without-shared-limit`, `cluster-with-shared-limit`, `app-cap-exhausted-by-one-agent`, `refusal-recorded`. The in-flight scenario uses the shared provider stub's slow call (4 s) as its call length.

## Run
```sh
npm install
npm run build        # builds web/dist (React + Vite); the server serves it, the API and its tests need no build
npm start            # loopback port 7837 locally; use the lab-proxy URL when opening a standalone lab
npm test             # server (node --test test/*.test.js), web (vitest), scripts (node --test scripts/*.test.mjs)
npm run doctor       # preflight: every scenario, story tokens, diagram data, netguard self-test, an HTTP pass, port free
npm run reset        # POST /api/reset for the "default" workspace; accepts <base-url> <workspace-id> or PRL_WORKSPACE
docker compose up --build -d   # OrbStack; published on 127.0.0.1:7837 only, non-root, read-only
```
Node 26. Heavy work on the Air: `air-test . -- npm test` (`git add` new files first). Reset clears the current workspace's run log and latest run only; it cannot reset the server's global Real call caps.

## The page
Six pages, the Mock or Real modal that opens the page (shared `mode-modal`, once per browser session), a Mock / Real toggle in the header (Real is unavailable with the server's plain reason when unconfigured) and presenter mode (press P) with a talk track (`docs/talk-track.md`, generated from the same data the page reads).

- **Rate limits**: seven scenario buttons, controls (capacity, refill, in-flight cap, node count, shared store, app-wide caps) and a load generator (steady, burst, spike), the verdict first, then a chart of allowed, refused, errors, tokens and in-flight calls over lab time; the bucket against a fixed window side by side; the two-node cluster view with and without sharing; the app-wide caps view; what the client sees on a refusal (the lab's model, UNVERIFIED); and the simulated gateway trace (shared `GatewayTrace`).
- **Real gateway**: a bounded serial, burst or concurrent measurement of the configured gateway, with actual statuses, latencies, token usage and observed selected headers.
- **Diagram**: `rate-limit-bucket`, loaded by name from diagram-studio data (`server/diagrams/`, exported from diagram-studio-LAB branch `feat/model-gateway-diagrams`, PR #35; re-export after it merges). Movable boxes, Simulate, speed, Reset restores the positions.
- **Left behind** (rule 27): the latest run's rows by layer through the shared `RunObservability`; Mock rows are `simulated`, Real gateway replies are `response`, and a layer the lab never touched says `not logged`.
- **Stories**: seven beats as data with `{{cast}}` tokens and four vertical packs (airlines, finance, health, retail). The default is the fictional PingAir Airlines (`airlines`, short name PingAir; the name comes from the shared brand file `server/src/brand/airlineBrand.js`); `customer.config.example.json` shows the brand override.
- **Limits and UNVERIFIED**: what the release notes say, what the lab models, and an open-question card (no result) for "can a rate-limit refusal trigger model fallback?".

## Observability (rule 27)
Nothing here is asserted to be product-logged. Mock writes one stdout line per decision (`<lab time> privilege-rate-limit-lab decision actor=... outcome=passed|limited|info code=... run=...`, no token); in Docker that is the container's stdout, and a collector could ship it to a SIEM (this lab configures none). Real writes response-only attempt summaries without the credential. Where Privilege logs rate-limit decisions is not in the release notes, so a gateway reply is labelled `response`, not `logged`. The run log and latest run are in memory per workspace and cleared by Reset.

## Customer config and workspaces
`customer.config.json` (git-ignored; see `customer.config.example.json`) may override only the brand. Host run: put it at the repo root. Docker: put it at `config/customer.config.json` (the `config/` directory is mounted read-only at `/run/config` and `CUSTOMER_CONFIG` points at it; no file means the default cast). Each browser tab sends its own `X-Workspace` id (rule 13); Reset clears the current workspace only.

API (all under `/api/`, each call in the workspace of its `X-Workspace` header): `GET health` (demo-health/1), `GET info`, `POST mode` (exactly `{source: "mock"}` or `{source: "real"}`), `GET scenarios`, `POST scenario/:id`, `POST run` (`{engine, config, profile}`; answers with `traces`), `POST real/run` (exactly `{profile: "serial"|"burst"|"concurrent"}`), `POST real/stop`, `GET story?vertical=`, `GET limits`, `GET diagram?name=&vertical=`, `GET observability`, `POST reset`.

## Port
**7837 is PROVISIONAL and not claimed yet** (the board, the shelf registry and the lab proxy do not know this lab). `PORT` overrides it for local use. The real port comes from `npm run ports -- --next` in demo-shelf-LAB when the owner claims it.

## What step 3 adds (owner-gated, not done)
The shelf registry entry (`docs/shelf-entry.json` is ready, with a provisional port and catalog id), the lab-proxy route, the submodule pin, the release and the port claim. See `docs/spec.md`.
