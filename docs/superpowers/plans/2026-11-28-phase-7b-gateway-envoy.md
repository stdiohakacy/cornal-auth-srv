# Phase 7b — Envoy gateway, agent packaging & load test Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put the 7a authz-agent behind a real Envoy (ext_authz over a Unix socket), packaged as a container. Prove two things:
- after a revoke, a request through Envoy gets 401 in under 5s, including with Redis stopped;
- the agent sustains 10k RPS with p99 under 30ms under k6.

**Architecture:**
- **Docker image:** one multi-stage `Dockerfile`, two targets that share the same build: `auth-srv` and `authz-agent`.
- **Compose profile `gateway`:**
  - `redis-gw`: its own Redis, so a test can stop it without touching the dev Redis;
  - `authz-agent`: listens on a UDS in a shared volume;
  - `envoy`;
  - `echo`: a tiny node upstream that returns the headers it received.
- **auth-srv:** runs on the host on port 3901 (the test app, or `node dist/main.js` for the bench). Containers reach it at `host.docker.internal:3901`.
- **Test project:** a new Vitest project, `gateway`, drives the whole chain.
- **Compose profile `bench`:** adds a TCP agent and k6, for the load test.

**Tech Stack:**
- Envoy `envoyproxy/envoy:v1.39.6` (2026-10-27);
- `grafana/k6:2.3.0` (2026-10-24);
- `node:24.22.1-alpine` (2026-10-22);
- Docker Compose v5. All tags are older than 14 days.
- No new npm packages.

**Spec:**
- `../CORNAL_AUTH_SYSTEM_DESIGN.md` §1.1–1.3;
- roadmap Phase 7 (the 7b items);
- plan `2026-11-28-phase-7a-authz-agent.md`, which produced the agent.

## Global Constraints

- **Envoy:**
  - ext_authz HTTP service over UDS `/var/run/cornal/authz.sock`, timeout `0.05s`, `failure_mode_allow: false`, `status_on_error: 503`;
  - forwards only the `authorization` request header to the agent;
  - copies `x-cornal-*` from the agent to the upstream; copies `www-authenticate` and `retry-after` to the client.
- **Client `x-cornal-*` headers are removed on every route before ext_authz runs**, including routes where ext_authz is disabled. A Lua filter placed first in the HTTP filter chain does this; the route config cannot remove headers by prefix.
- **Route table:**
  - `/internal/*` → `direct_response` 404, never proxied (the revocation snapshot is internal-only);
  - `/auth/*` and `/.well-known/*` → auth-srv with ext_authz **disabled**;
  - `/iam/*` → auth-srv with ext_authz;
  - every other path → `echo` with ext_authz.
- **Path handling:** `normalize_path: true`, `merge_slashes: true`.
- **Agent container:**
  - runs as user `node`;
  - socket mode `0o666`, set by the agent after `listen`. The volume shared only with Envoy is the access boundary;
  - readiness: `/readyz` on admin port 9901.
- **Shared token:** the gateway stack and the gateway tests use the fixed internal token `gateway-internal-token-000000000000000` (≥ 32 chars), named `GATEWAY_INTERNAL_TOKEN` in compose.
- **Ports:** host `8080` → Envoy, `6380` → `redis-gw`, `9901` → agent admin. The bench agent uses `9191` on TCP plus its own admin port `9902`.
- **Code rules:**
  - no `any`, no `!`;
  - `.mjs` scripts use only Node built-ins plus imports from `dist/`;
  - pnpm `minimumReleaseAge` 14 days.
- **Isolation:** the existing `pnpm test:int` and `pnpm test:e2e` must not require the gateway stack.

## Review Focus

1. **Header spoofing:** a client sends `x-cornal-org: <someone else's org>` with a personal token. The upstream must not see that header. Covered by the Task 3 test `strips client x-cornal-* headers`.
2. **Internal endpoint exposure:** `GET /internal/revocations?snapshot=1` with the correct `x-internal-token` sent through Envoy must still return 404. Covered by the Task 3 test `never proxies /internal`.
3. **Agent down or slow:** Envoy must deny with 503, never fail open. Covered by the Task 3 test `denies with 503 when the agent is down`.
4. **Socket permissions:** Envoy runs as a different uid than the agent. A socket created with the default umask would turn every request into a 503. Covered by the Task 1 test `serves over a Unix socket that other users can connect to`, and by Task 2's stack boot check.
5. **Public routes with a junk Authorization header:** `/auth/login` must not be blocked by ext_authz even when a stale token is sent. Covered by the Task 3 test `does not run ext_authz on /auth and /.well-known`.

---

### Task 1: Agent socket permissions and Docker image

**Files:**
- Modify:
  - `src/agent/agent.ts`: `chmodSync(socketPath, 0o666)` after the authz listener binds a socket path;
  - `test/integration/authz-agent.int-spec.ts`: new test.
- Create:
  - `Dockerfile` with stages `build` → `runtime`, and targets `auth-srv` and `authz-agent`;
  - `.dockerignore`.

**Interfaces:**
- Produces:
  - image targets used by Task 2 compose: `docker build --target authz-agent -t cornal-authz-agent:dev .`;
  - the runtime image has the directory `/var/run/cornal`, owned by `node`. A fresh named volume copies that ownership.
- Dockerfile shape:
  - **build stage:** `node:24.22.1-alpine`; `corepack enable`; `COPY package.json pnpm-lock.yaml pnpm-workspace.yaml`; `pnpm install --frozen-lockfile`; `COPY . .`; `pnpm build`; `pnpm prune --prod`.
  - **runtime stage:** copies `dist`, `node_modules` and `package.json`; sets `NODE_ENV=production` and `USER node`.
  - **targets:** `auth-srv` runs `CMD ["node","dist/main.js"]`; `authz-agent` runs `CMD ["node","dist/agent/main.js"]` with `EXPOSE 9901`.
  - **`.dockerignore`:** `node_modules`, `dist`, `.env*`, `.superpowers`, `openapi`, `coverage`, `.git`.

- [ ] **Step 1: Write the failing test.**
  - Name: `serves over a Unix socket that other users can connect to`.
  - Setup: start the agent with `AGENT_SOCKET_PATH` = `<os.tmpdir()>/cornal-agent-<uuid>.sock`.
  - Asserts:
    - `statSync(path).mode & 0o777` equals `0o666`;
    - a request with a valid token sent through `http.request({ socketPath, path: '/orders' })` returns 200;
    - after `stop()`, starting a second agent on the same path succeeds, because the leftover socket is unlinked.
- [ ] **Step 2: Run the test and watch it fail.**
  - Run: `pnpm vitest run --project integration test/integration/authz-agent.int-spec.ts -t "Unix socket"`
  - Expected: FAIL on the mode assertion (`0o755`, or whatever the umask leaves).
- [ ] **Step 3: Implement the `chmodSync`, `Dockerfile` and `.dockerignore`.**
- [ ] **Step 4: Verify.**
  - Run: `pnpm vitest run --project integration test/integration/authz-agent.int-spec.ts && docker build --target authz-agent -t cornal-authz-agent:dev . && docker run --rm cornal-authz-agent:dev node -e "import('./dist/agent/agent-config.js').then(()=>console.log('ok'))"`
  - Expected: tests PASS, the image builds, and the container prints `ok`.
  - If `pnpm prune --prod` or corepack misbehaves inside the image, fix it in the Dockerfile and ledger a ruling. Never add packages to make it work.

### Task 2: Envoy config, echo upstream, compose `gateway` profile

**Files:**
- Create:
  - `deploy/envoy/envoy.yaml`;
  - `deploy/gateway/echo-upstream.mjs`.
- Modify: `docker-compose.yml`, adding services with `profiles: ['gateway']`:
  - `redis-gw`;
  - `authz-agent` (build target `authz-agent`);
  - `envoy`;
  - `echo`.

**Interfaces:**
- Consumes: Task 1 image target and socket mode.
- Produces, for Task 3:
  - Envoy at `http://localhost:8080`;
  - `redis-gw` at `redis://localhost:6380`;
  - agent admin at `http://localhost:9901`;
  - auth-srv expected on the host at port 3901;
  - compose service names `redis-gw`, `authz-agent`, `envoy`, `echo`.
- `echo-upstream.mjs`: a `node:http` server on 8080. It answers every request with 200 and the JSON `{ method, path, headers }`.
- `authz-agent` service environment:

  | Variable | Value |
  |---|---|
  | `AGENT_SOCKET_PATH` | `/var/run/cornal/authz.sock` |
  | `AGENT_ADMIN_PORT` | `9901` |
  | `AUTH_API_URL` | `http://host.docker.internal:3901` |
  | `INTERNAL_API_TOKEN` | `${GATEWAY_INTERNAL_TOKEN:-gateway-internal-token-000000000000000}` |
  | `REDIS_URL` | `redis://redis-gw:6379` |
  | `JWT_ISSUER` | `${JWT_ISSUER:-http://localhost:3001}` |
  | `JWT_AUDIENCE` | `${JWT_AUDIENCE:-cornal-platform}` |

  - The service also gets `extra_hosts: ['host.docker.internal:host-gateway']`, a healthcheck that runs `wget -qO- localhost:9901/livez`, and the volume `authz-sock:/var/run/cornal`.
  - The healthcheck uses liveness, not readiness, because readiness needs auth-srv, which starts later.
- `envoy` service:
  - mounts `envoy.yaml` read-only and `authz-sock`;
  - publishes `8080:8080`;
  - `depends_on: authz-agent (service_healthy)`.
- `envoy.yaml` implements the Global Constraints:
  - Lua filter → ext_authz filter → router;
  - clusters `authz_agent` (pipe), `auth_srv` (`host.docker.internal:3901`), `echo` (`echo:8080`).

- [ ] **Step 1: Validate the Envoy config.**
  - Run: `docker run --rm -v $PWD/deploy/envoy/envoy.yaml:/e.yaml:ro envoyproxy/envoy:v1.39.6 --mode validate -c /e.yaml`
  - Expected: `configuration '/e.yaml' OK`.
- [ ] **Step 2: Boot the stack.**
  - Run: `docker compose --profile gateway up -d --build --wait`
  - Expected: all four services are healthy or running.
- [ ] **Step 3: Smoke test with curl, before auth-srv is up.**
  - Run: `curl -s -o /dev/null -w '%{http_code}' localhost:8080/orders` and `curl -s -o /dev/null -w '%{http_code}' localhost:8080/internal/revocations?snapshot=1`
  - Expected:
    - `/orders` returns **401**: the agent is up and has no keys yet, so any token fails;
    - `/internal/...` returns **404**.
  - A 503 on `/orders` means Envoy cannot reach the socket, which is Review Focus #4. Fix it before moving on.
- [ ] **Step 4: Confirm the default stack is untouched.**
  - Run: `docker compose up -d --wait && docker compose ps --format '{{.Name}}'`
  - Expected: the default stack is unchanged, and the gateway services start only with `--profile gateway`.

### Task 3: `gateway` Vitest project — tests through Envoy

**Files:**
- Modify:
  - `vitest.config.ts`: project `gateway`, include `test/gateway/**/*.gw-spec.ts`, the same `globalSetup` as e2e, `fileParallelism: false`;
  - `package.json`: script `"test:gateway": "vitest run --project gateway"`.
- Create:
  - `test/gateway/support/gateway.ts` (helpers);
  - `test/gateway/envoy.gw-spec.ts`.

**Interfaces:**
- Consumes:
  - Task 2 ports and services;
  - `createTestApp` (e2e support) with `APP_ROLE: 'api'`, `INTERNAL_API_TOKEN: GATEWAY_INTERNAL_TOKEN`, `REDIS_URL: 'redis://localhost:6380/0'`, and the same HTTP and worker modules as `test/e2e/authz-agent.e2e-spec.ts`. The app then calls `app.listen(3901, '0.0.0.0')`.
- Produces, in `test/gateway/support/gateway.ts`:
  ```ts
  export const ENVOY = 'http://localhost:8080';
  export const GATEWAY_INTERNAL_TOKEN = 'gateway-internal-token-000000000000000';
  export function compose(...args: string[]): Promise<void>; // execFile('docker', ['compose', '--profile', 'gateway', ...args])
  export function waitUntil<T>(probe: () => Promise<T>, accept: (v: T) => boolean, withinMs: number): Promise<T>;
  ```
- Setup:
  - `beforeAll` waits until `GET localhost:9901/readyz` returns 200, within 15s. The agent retries JWKS every 5s.
  - `afterAll` runs `compose('start', 'redis-gw', 'authz-agent')`, so a failed test never leaves the stack broken.
- Account setup (register and log in) happens **before** any test stops Redis. The throttler needs Redis.

- [ ] **Step 1: Write the tests.**
  - `forwards a valid request with x-cornal headers to the upstream`: `GET /orders` through Envoy returns 200, and the echo body's `headers['x-cornal-user']` equals the token's `sub`.
  - `strips client x-cornal-* headers`:
    - with a personal token, send `x-cornal-org: spoofed` and `x-cornal-user: attacker`;
    - the echo shows `x-cornal-user` = the real `sub`, and no `x-cornal-org`.
  - `rejects a missing token with 401 without reaching the upstream`: the status is 401 and the body is not echo JSON.
  - `never proxies /internal`: `GET /internal/revocations?snapshot=1` with the correct `x-internal-token` → 404.
  - `does not run ext_authz on /auth and /.well-known`:
    - `GET /.well-known/jwks.json` with `authorization: Bearer junk` → 200;
    - `POST /auth/login` with junk bearer and bad credentials → 401 from auth-srv (a JSON problem body with a `code` field), not from Envoy.
  - `rejects a revoked device through Envoy within 5s`: log in on two devices; device A runs `DELETE /iam/me/sessions/:sid` (through Envoy); `relay()`; poll `/orders` with device B until 401 `token_stale`, within 5000ms.
  - `rejects a suspended member through Envoy within 5s with Redis stopped`:
    - prepare an owner and a member first;
    - `compose('stop', 'redis-gw')`;
    - suspend the member through Envoy `/iam/...`; `relay()`;
    - poll `/orders` with the member's org token until 401, within 5000ms;
    - `compose('start', 'redis-gw')` in `finally`.
  - `denies with 503 when the agent is down`:
    - `compose('stop', 'authz-agent')`;
    - `/orders` with a valid token → 503;
    - `compose('start', 'authz-agent')`, then wait for `/readyz`.
- [ ] **Step 2: Run the tests.**
  - Run: `docker compose --profile gateway up -d --build --wait && pnpm build && pnpm test:gateway`
  - Expected: PASS. This is verification of Tasks 1–2.
  - Mutation check: remove the Lua filter from `envoy.yaml`, then `docker compose --profile gateway restart envoy`. The spoofing test must FAIL. Restore the filter.
- [ ] **Step 3: Confirm the other suites do not depend on the stack.**
  - Run: `docker compose --profile gateway stop && pnpm test:int && pnpm test:e2e`
  - Expected: PASS without the gateway stack.

### Task 4: k6 load test

**Files:**
- Create:
  - `bench/k6/agent.js`: direct to the TCP agent;
  - `bench/k6/envoy.js`: through Envoy;
  - `scripts/bench/run-bench.mjs`.
- Modify:
  - `docker-compose.yml`: services with `profiles: ['bench']`:
    - `authz-agent-tcp`: same image, `AGENT_PORT=9191`, `AGENT_ADMIN_PORT=9902`, published `9191` and `9902`;
    - `k6`: `grafana/k6:2.3.0`, mounts `bench/k6`, `extra_hosts` like the agent;
  - `package.json`: script `"bench:agent": "node scripts/bench/run-bench.mjs"`.

**Interfaces:**
- Consumes:
  - `dist/modules/session/infrastructure/key-ring.js` (`KeyRing.fromConfig`);
  - `dist/modules/session/infrastructure/jose-token-service.js` (`JoseTokenService.issue`);
  - the Task 2 stack.
- `run-bench.mjs` steps:
  1. Generate a P-256 PKCS#8 key → `JWT_SIGNING_KEYS=[{kid:'bench',pem}]`.
  2. Spawn `node dist/main.js` with `APP_ROLE=api`, `PORT=3901`, that key, and `INTERNAL_API_TOKEN=gateway-internal-token-000000000000000`. The app loads `.env` for the DB and Redis URLs.
  3. Mint an org-scoped token with the same key through `JoseTokenService` (`org` claims with fixed ids, `pbits` `'AQ'`).
  4. `docker compose --profile gateway --profile bench up -d --wait`, then wait until `localhost:9902/readyz` returns 200.
  5. Run `docker compose --profile bench run --rm k6 run -e TOKEN=… /bench/agent.js`, then `envoy.js`.
  6. Kill the app.
  - It exits non-zero if a k6 threshold fails.
- k6 scripts:
  - executor `constant-arrival-rate`, `rate: 10000`, `timeUnit: '1s'`, `duration: '30s'`, `preAllocatedVUs: 200`, `maxVUs: 1000`;
  - `agent.js` targets `http://host.docker.internal:9191/orders`, with thresholds `http_req_duration: ['p(99)<30']`, `http_req_failed: ['rate<0.001']`, `checks: ['rate>0.999']` (status 200);
  - `envoy.js` targets `http://host.docker.internal:8080/orders` with the same checks. Its p99 threshold is the SD figure (`p(99)<30`), reported but not required (`abortOnFail: false`). It measures the whole hop: Envoy, agent, and the echo upstream.

- [ ] **Step 1: Run the bench.**
  - Run: `pnpm build && pnpm bench:agent 2>&1 | tee .superpowers/sdd/2026-11-28-phase-7b-gateway-envoy/bench.log`
  - Expected: `agent.js` passes its thresholds (10k RPS sustained, p99 < 30ms).
- [ ] **Step 2: If the agent misses 10k RPS or p99 30ms on this machine:**
  - Do not loosen the threshold. Profile first (`--cpu-prof` on the agent) and find the cause (for example, ES256 verify cost, or Docker Desktop networking).
  - Ledger it as `Task 4: Ruling: <measured numbers, cause, decision>`. The decision is either a fix with a before/after number, or a recorded machine limit with the evidence.
  - Stop and ask the user before adding a verified-token cache, because it changes security semantics.

### Task 5: Docs and full gate

**Files:**
- Modify:
  - `docs/superpowers/plans/2026-11-26-cornal-auth-roadmap.md`: tick the 7b items and "Done when", with the measured k6 numbers;
  - `CLAUDE.md`: commands `docker compose --profile gateway up -d --build --wait`, `pnpm test:gateway`, `pnpm bench:agent`;
  - `.claude/rules/architecture.md`: Envoy strips `x-cornal-*`; `/internal/*` is never routed by the gateway; new public routes must decide ext_authz on or off in `deploy/envoy/envoy.yaml`.

- [ ] **Step 1: Update the docs.**
- [ ] **Step 2: Run the full gate.**
  - Run: `pnpm format && pnpm lint && pnpm exec tsc --noEmit && pnpm test && pnpm test:int && pnpm test:e2e && pnpm build && docker compose --profile gateway up -d --build --wait && pnpm test:gateway`
  - Expected: all green.
  - Then `docker compose --profile gateway --profile bench stop`, so the extra containers are not left running.
