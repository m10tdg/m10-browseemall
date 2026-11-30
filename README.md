# M10 BrowseEmAll

Cross-browser testing service for the M10 platform. The m10-frontend **Test Environments** page (`/admin/test-environments`) uses it for these features:

| Feature | What it does |
| --- | --- |
| **Live Testing** | Lets you drive a real remote browser (Chrome, Firefox, Safari/WebKit or Edge) from the M10 UI. Frames stream over a WebSocket, and your mouse, keyboard, wheel and paste input goes back. |
| **Compare** | Opens 2–4 browsers side by side, with optional synchronised input. A snapshot gives you pixel diffs plus element-level layout differences against the first browser. |
| **Visual Testing** | Captures screenshots for browser × resolution combinations, with an optional full page and delay. It diffs each one against an approved baseline and against the reference browser, and you approve shots to make them the new baseline. |
| **Page Analytics** | Measures Core Web Vitals (TTFB, FCP, LCP, CLS, TBT) and load metrics in each browser. It reports network and JS errors, runs HTML/CSS/SEO/accessibility/security checks, and checks feature compatibility against target browser versions (MDN browser-compat-data). It can crawl up to 20 pages on the same site. |
| **Test Recorder** | Records tests in a remote browser or with the Chrome extension, or imports a Chrome DevTools recording. It includes a step and locator editor, and runs tests with Playwright or on Selenium Grid. Healing uses record-time candidates only. Runs produce a repair report with accept/reject, and you can export Playwright or Selenium code (JS, Python, Java, C#, Ruby). |
| **Selenium Grid** | Shows grid nodes, slots, sessions and queue (GraphQL), lets you drain nodes and stop sessions, and runs recorded tests on the grid. Tenants can connect their own grids. |

## Architecture

```
m10-frontend ──/bea-api (Vite proxy, ws)──► apps/api  (Fastify 5, port 4007)
                                              │  ├─ Playwright: live/compare/record sessions, visual, analytics, runs
                                              │  ├─ selenium-webdriver: runs on Selenium Grid
                                              │  ├─ pg-boss queues (visual-run, analytics-run, test-run)
                                              │  └─ artifacts on disk, served via HMAC-signed URLs
                                              ├─► PostgreSQL 16 (docker, 127.0.0.1:5433)
                                              └─► Selenium Grid 4 hub (docker, :4444) + chrome/firefox/edge nodes
extension/ (MV3) ──── REST ────────────────►  apps/api
```

- **`packages/core`** (`@m10/bea-core`) holds the shared types and the **in-page runtime** (`window.__m10`), which is bundled with esbuild into a single IIFE. The runtime covers locator generation, fingerprints, element resolution and healing, actionability, wait oracles, the recorder and vitals. The same bundle is injected by Playwright, by Selenium (`executeScript`) and by the extension, so recording and replay use identical logic in every driver. The package also contains the code exporters and the Chrome Recorder importer.
- **`apps/api`** (`@m10/bea-api`) uses Drizzle ORM (migrations in `apps/api/drizzle`, applied at startup) and runs its workers in-process by default (`RUN_WORKERS`).
- **`extension/`** is a Manifest V3 recorder. It adds a shadow-DOM toolbar for assertions and saves the test to the API.

### Authentication

The service does not issue tokens. It verifies the HS256 JWTs that the M10 **auth-service** signs (`aud=m10-tenant`, `iss=m10-auth-service`), using the same `JWT_SECRET`. Every row is scoped to the token's `tenantId`.

| Role | Access |
| --- | --- |
| `admin`, `test_engineer`, `developer` | Can start sessions and create or edit tests. |
| `standard_user` | Read-only. Can watch live sessions but not control them. |
| `admin`, `test_engineer` | Can change the healing settings. |
| `admin` | Can manage grids. |

The live WebSocket takes the token as `?token=`, because browsers cannot set headers on WebSockets. Errors use the M10 shape `{ "error": "..." }`.

## Running locally

Prerequisites: Node ≥ 22, Docker, and the M10 infra stack (auth-service on :4005).

```bash
npm install
npm run browsers:install                  # Playwright Chromium, Firefox, WebKit
cp apps/api/.env.example apps/api/.env    # then set JWT_SECRET (see below)
docker compose --profile full-grid up -d  # Postgres + Selenium hub + Chrome, Firefox, Edge nodes
npm run dev                               # builds core, starts the API on :4007 (runs migrations)
```

`JWT_SECRET` must equal the auth-service secret. Locally you can read it from the infra container:

```bash
docker inspect infra-auth-service-1 --format '{{range .Config.Env}}{{println .}}{{end}}' | grep ^JWT_SECRET=
```

Edge uses the installed Microsoft Edge (`EDGE_CHANNEL=msedge`). If Edge is not installed, the Edge button is disabled in the UI and the API's `/browsers` reports why.

**Selenium Grid nodes:**

- `docker compose up -d` starts only the Chrome node.
- `--profile full-grid` also starts the Firefox and Edge nodes. Each node needs about 1–1.5 GB while a session runs, so give Docker at least 6 GB for the full grid. On Windows, set `memory=` in `%UserProfile%\.wslconfig`.
- `SELENIUM_NODE_MAX_SESSIONS` (default 1) sets the number of parallel sessions per node.
- VNC is disabled to save memory.
- Grid browsers run inside Docker, so a site served on your machine must be opened as `http://host.docker.internal:<port>`, not `localhost`. The server must listen on `0.0.0.0`.

**Frontend:** m10-frontend's `vite.config.ts` proxies `/bea-api` (including WebSockets) to `VITE_BEA_PROXY_TARGET` (default `http://localhost:4007`). To call the API directly instead, set `VITE_BEA_SERVICE_URL`.

**Extension:**

1. Run `npm run build:extension`.
2. Load `extension/dist` as an unpacked extension.
3. Paste the service URL and your access token into its Connection settings. You can copy both from *Test Recorder → Browser Extension* in M10.

**Docker image:** `docker compose --profile app up -d api` builds the API on the official Playwright image.

## Robust-testing methodology mapping

The design follows *Methodologies_Robust_Web_Testing* and the *Test Recorder Geliştirme Planı*. **No LLM is used anywhere**: healing only chooses among candidates captured at record time.

| ID | Where |
| --- | --- |
| A1 priority-ranked locators (testid › role › label › placeholder › id › name › css › text › xpath) | `core/src/page/locators.ts` (`generateLocators`) |
| A2 configurable test-id attributes | tenant settings `testIdAttributes` (UI: *Healing settings*) |
| A3 role + accessible name | `core/src/page/dom.ts` (role/name computation) |
| A4 minimal robust XPath (ROBULA+-style) | `locators.ts` (`xpathFor`) |
| A5 anchor-based locators | `locators.ts` (`anchorTextFor`, `scope`) |
| A6 fingerprint capture | `core/src/page/fingerprint.ts` |
| B1 multi-locator voting | `core/src/page/resolve.ts` |
| B2 Similo-style weighted similarity | `resolve.ts` (`similarity`) |
| B3 visual-overlap equivalence (IoU ≥ 0.85) | `resolve.ts` |
| B4 context-based repair | partial: ancestor path and neighbour texts are similarity features; no full tree matching |
| B5 learned weights | data only: accept/reject decisions are stored in `repair_feedback`; weights are still fixed |
| B6 image-based locators | not implemented (the doc marks it as a last resort) |
| C1 score ≥ 0.75 **and** margin ≥ 0.15 to runner-up | `resolve.ts` gate; thresholds are tenant settings |
| C2 semantic consistency (tag/role/type compatibility) | `resolve.ts` (`semanticallyCompatible`) |
| C3 healing never changes assertions | `apps/api/src/modules/runner/engine.ts` |
| C4 record-time candidates only | `resolve.ts` + engine; strict pass is reported separately |
| D1–D8 LLM controls | not applicable: no LLM is used |
| E1/E2 behavioural, auto-retrying assertions (9 types) | runtime `readState` + engine assertion loop |
| E3 honest metrics | runs report `strictPassed` (no healing) next to pass/fail; *Selector Health* shows both rates |
| F1 actionability before every action | `runtime.ts` (`actionability`) |
| F2/F4 condition waits + network/DOM idleness | `runtime.ts` (`waitQuiet`, fetch/XHR tracking) |
| F3 mutation-based wait hints | recorder captures `waitHint`; replay checks it (`checkHint`) |
| F5 tuned timeouts | configurable per tenant and per step; not learned |
| F6 flakiness by re-execution | `run.retries`; a pass after a retry is reported as `flaky` |
| G1 repair report | run page: how each step was found (primary/backup/similarity), score, agreement, candidates |
| G2 one-click accept/reject | `POST /recorder/tests/:id/steps/:stepId/repair` |
| G3 interactive step editor | recorder page: edit, reorder, delete steps; reorder or remove locators; highlight in the live page |
| G4 selector health dashboard | `GET /recorder/health` + *Selector Health* panel |
| H1 failure classification | engine `classifyError`: locator, healing_rejected, assertion, timing, navigation, authentication, browser_crash, script |
| H2 saved session state | *Save signed-in session* during recording; AES-256-GCM encrypted, never exported |
| H3 popups / dialogs | dialog steps are pre-armed by look-ahead; new tabs are followed |

## Security notes

- **SSRF:** sessions load arbitrary URLs. For hosted deployments, set `BLOCK_PRIVATE_NETWORKS=true` so that private, loopback and link-local targets are rejected. It is `false` by default for local development.
- **Session state:** stored session cookies and storage are encrypted with a key derived from `STATE_ENCRYPTION_KEY` (or `JWT_SECRET`). They are never included in exports.
- **Artifacts:** screenshots are served only through expiring HMAC-signed URLs.
- **Session limits:** `MAX_LIVE_SESSIONS_PER_TENANT` caps concurrent sessions, and idle sessions close after `LIVE_IDLE_TIMEOUT_SEC`.
- **Grid secrets:** registration secrets for tenant grids are encrypted at rest.
