# Phase 7a — authz-agent core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A second deployable, `dist/agent/main.js`, that answers Envoy `ext_authz` HTTP checks from memory only: it verifies the JWT against a cached JWKS, checks the RevocationMap, and returns 200 with `x-cornal-*` headers or 401 `token_stale`. It has no Nest, no DB, and keeps working while auth-srv or Redis is down.

**Architecture:**
- **Reused from 6b:** `RevocationMap` (SDK) and the `RevocationFeed` loop. The feed becomes framework-free so the agent and auth-srv run the same code; Nest keeps a thin lifecycle adapter.
- **New in the agent:**
  - JWKS cache that refreshes in the background;
  - ext_authz decision function (pure);
  - per-prefix stale-feed policy;
  - two `node:http` listeners: authz traffic on a UDS or TCP, probes on an admin port.
- **Moved to `src/sdk`:** JWT verification shared with `JoseTokenService`, ready for extraction into `@cornal/authz`.

**Tech Stack:**
- `node:http` (Node 24), `jose@6.2.17`, `ioredis@6.0.0`, `zod@4.6.7`, `pino@10.4.0`. **No new dependencies.**

**Spec:**
- `../CORNAL_AUTH_SYSTEM_DESIGN.md` §1.1–1.3;
- roadmap `docs/superpowers/plans/2026-11-26-cornal-auth-roadmap.md` Phase 7.

**Scope split:**
- **Phase 7b (next plan):** Envoy config (strip `x-cornal-*`, 50ms timeout, `failure_mode_allow: false`, ext_authz over UDS), container packaging, k6 10k RPS / p99 < 30ms, and the "revoke → 401 through Envoy in < 5s, Redis stopped" check.
- **7a (this plan):** proves the same < 5s guarantee against the agent directly (Task 7).

## Global Constraints

- **Code rules:**
  - no `any`, no `!`; `as` only at trusted boundaries;
  - no barrel files;
  - imports going `../../` or further use `#src/...` in `src/`; relative imports in `test/`;
  - ESM imports end in `.js`.
- **Agent dependencies:** `src/agent/**` and everything it imports transitively must not import `@nestjs/*`, `typeorm`, or `pg` (roadmap: "no Nest DI and no DB").
- **Packages:**
  - no new packages; forbidden: class-validator, lodash, moment, dotenv, passport;
  - pnpm `minimumReleaseAge` 14 days, never add to `minimumReleaseAgeExclude`.
- **Agent config:** parsed once with Zod from `process.env` in `src/agent/agent-config.ts`; agent code never reads `process.env` elsewhere.
- **Fixed values:**
  - JWT leeway 30s (`clockTolerance`), `alg` ES256, `typ` `at+jwt`, `iss`/`aud` from config;
  - JWKS refresh every 5 minutes, plus on an unknown `kid` (at most once per 30s);
  - feed: `XREAD BLOCK 1s`; snapshot fallback every 2s; `prune()` every 5s in the agent (10s stays in auth-srv);
  - feed counts as stale after 30s without a successful sync;
  - stale feed: `/admin/*` and `/finance/*` fail-closed (503); other paths fail-open with an alert log.
- **Response headers:**
  - 200 carries `x-cornal-user`, `x-cornal-session`, and, only for org-scoped tokens, `x-cornal-org`, `x-cornal-pcv`, `x-cornal-pbits`;
  - a stale token gets 401 with `WWW-Authenticate: Bearer error="invalid_token", error_description="token_stale"`.
- **Snapshot source:** `GET {AUTH_API_URL}/internal/revocations?snapshot=1` with header `x-internal-token: INTERNAL_API_TOKEN`; response validated with `RevocationSnapshotResponseSchema`.
- **Probes:** readiness = JWKS loaded **and** feed not stale. Probes live on a separate admin listener, because ext_authz forwards every client path and a client could otherwise reach them.

## Review Focus

1. **Path tricks around fail-closed:** `/admin?x=1`, `//admin/x`, `/Admin/x`, `/%61dmin/x`, `/admin` with no trailing slash must all count as `/admin/*`, while `/administrator` must not. Covered by the Task 4 test `normalizes paths before matching fail-closed prefixes`.
2. **auth-api down longer than the JWKS refresh period:** keep verifying with the last good key set and never drop it on a failed fetch. Covered by the Task 3 test `keeps the last good set when a refresh fails`.
3. **Flood of tokens with a forged `kid`:** at most one JWKS fetch per 30s, never one per request. Covered by the Task 3 test `refetches on an unknown kid at most once per 30s`.
4. **Agent boots while auth-api and Redis are unreachable:** the process stays up and reports not ready, then becomes ready once both are back. Covered by the Task 6 test `boots while dependencies are down and turns ready when they return`.
5. **Odd `Authorization` headers** (`bearer x` lowercase, `Bearer` with no token, `Basic …`, two tokens, an 8 KB value): always 401, never a 500 or a crash. Covered by the Task 4 test `rejects malformed Authorization headers with 401`.

---

### Task 1: SDK `verifyAccessToken`, shared with `JoseTokenService`

**Files:**
- Create: `src/sdk/verify-access-token.ts`, `src/sdk/verify-access-token.spec.ts`
- Modify: `src/modules/session/infrastructure/jose-token-service.ts` (`verify` delegates; `readOrgClaims` moves to the SDK)

**Interfaces:**
- Produces:
  ```ts
  export const ACCESS_TOKEN_TYPE = 'at+jwt';
  export const ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS = 30;
  export type VerifiedOrg = { id: string; mid: string; mv: number; ov: number; pcv: number; pbits: string };
  export type VerifiedAccessToken = {
    sub: string; sid: string; uv: number; amr: string[];
    authTime: number /* epoch s */; exp: number /* epoch s */; org?: VerifiedOrg;
  };
  export type AccessTokenKeys = Parameters<typeof jwtVerify>[1]; // CryptoKey | KeyObject | JWTVerifyGetKey
  export function verifyAccessToken(
    token: string, keys: AccessTokenKeys, options: { issuer: string; audience: string },
  ): Promise<VerifiedAccessToken | undefined>;
  export function revocationClaimsOf(token: VerifiedAccessToken): RevocationClaims; // from ./revocation-map.js
  ```
  - If `Parameters<typeof jwtVerify>[1]` does not compile because of overloads, declare the union `CryptoKey | KeyObject | JWTVerifyGetKey` explicitly. That is not a ruling.
  - `JoseTokenService.verify` maps the result to the existing `AccessClaims`: `authTime: fromEpochSeconds(...)` and `org → OrgClaims`. Its public behavior does not change.

- [ ] **Step 1: Write the failing tests** in `verify-access-token.spec.ts`. Set up with `generateKeyPair('ES256')` and `SignJWT`.
  - `accepts an org-scoped token and returns every claim`: `org` equals `{ id, mid, mv, ov, pcv, pbits }`.
  - `accepts a token without org claims`: `org` is undefined.
  - `rejects partial org claims`: `org` is set but `pcv` is missing → `undefined`.
  - `rejects a wrong typ, a wrong audience, and a token expired more than 30s ago` → `undefined`. A token expired 10s ago is accepted.
  - `revocationClaimsOf maps org fields to mid/org/mv/ov`, and returns only `{ sub, sid, uv }` when there is no org.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project unit src/sdk/verify-access-token.spec.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement `verify-access-token.ts`.** Move the claim checks from `JoseTokenService.verify` and `readOrgClaims`. Then rewrite `JoseTokenService.verify` to call `verifyAccessToken(token, this.keys.verificationKeys, { issuer, audience })`.
- [ ] **Step 4: Run the SDK and session tests and confirm they pass.**
  - Run: `pnpm vitest run --project unit src/sdk src/modules/session`
  - Expected: PASS, including the unchanged `jose-token-service.spec.ts`.

### Task 2: Framework-free `RevocationFeed`

**Files:**
- Modify: `src/modules/revocation/infrastructure/revocation-feed.ts`
  - drop the `@nestjs/common` import and the lifecycle `implements`;
  - add `start()` and `stop()`;
  - inject the logger;
  - make the polling settings configurable;
  - add `staleForMs`.
- Create: `src/modules/revocation/infrastructure/revocation-feed.lifecycle.ts`, holding `RevocationFeedLifecycle implements OnApplicationBootstrap, OnApplicationShutdown`, which calls `feed.start()` and `feed.stop()`.
- Modify: `src/modules/revocation/revocation-feed.module.ts`
  - provide `RevocationFeed` through a factory: `new RevocationFeed({ ..., logger: new Logger('RevocationFeed'), poll: { pruneEveryMs: seconds(10) } })`;
  - provide `RevocationFeedLifecycle`.
- Modify: `test/integration/revocation-feed.int-spec.ts`: `start()`/`stop()` replace the lifecycle calls, plus the new tests.

**Interfaces:**
- Produces:
  ```ts
  export type FeedLogger = { log(msg: string): void; warn(msg: string): void; debug(msg: string): void };
  export type FeedPolling = { blockMs: number; fallbackPollMs: number; pruneEveryMs: number; batch: number };
  export const REVOCATION_POLL: FeedPolling; // blockMs 1s, fallbackPollMs 2s, pruneEveryMs 10s, batch 500
  export class RevocationFeed {
    constructor(deps: {
      map: RevocationMap; redis: Redis; reader: RevocationSnapshotReader; clock: Clock;
      stream: string; logger: FeedLogger; poll?: Partial<FeedPolling>;
    });
    start(): Promise<void>;   // never rejects: a failed first sync is logged and retried by the loop
    stop(): Promise<void>;
    get lastLagMs(): number | undefined;
    get lastSyncAtMs(): number | undefined;
    staleForMs(nowMs: number): number; // Infinity before the first successful sync
  }
  ```
  - Both Nest `Logger` and a pino logger satisfy `FeedLogger` structurally. If pino's overloads do not fit, the agent wraps it in an object with three arrow functions. That is not a ruling.

- [ ] **Step 1: Write the failing tests** in `revocation-feed.int-spec.ts`. Switch the existing five tests to `start()`/`stop()` and the deps object.
  - `start() resolves while the snapshot source and Redis are both down, then syncs when the source returns`:
    - use a reader that throws until a flag flips, plus an offline Redis;
    - `start()` resolves;
    - `staleForMs(Date.now())` is `Infinity`;
    - after the flag flips, a PG entry applies within 3s and `staleForMs` < 3000.
  - `staleForMs stays small while Redis serves the stream`: after `start()` and a 1.5s wait, `staleForMs(Date.now())` < 1500.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project integration test/integration/revocation-feed.int-spec.ts`
  - Expected: FAIL (type errors / `start` is not a function).
- [ ] **Step 3: Implement the feed changes.**
  - `#resync` failures inside `start()` go through `#warnOutage` with the cursor cleared, and the loop keeps retrying.
  - `staleForMs` is computed from `lastSyncAtMs`.
- [ ] **Step 4: Run the feed and enforcement tests and confirm they pass.**
  - Run: `pnpm vitest run --project integration test/integration/revocation-feed.int-spec.ts && pnpm vitest run --project e2e test/e2e/revocation-enforcement.e2e-spec.ts`
  - Expected: PASS. The guard still sees revocations within 1s.

### Task 3: `JwksCache`

**Files:**
- Create: `src/agent/jwks-cache.ts`, `src/agent/jwks-cache.spec.ts`

**Interfaces:**
- Produces:
  ```ts
  export const JWKS_REFRESH = { everyMs: minutes(5), unknownKidGapMs: seconds(30) } as const;
  export class JwksCache {
    constructor(fetchJwks: () => Promise<JSONWebKeySet>, nowMs: () => number, logger: FeedLogger);
    start(): Promise<void>;      // first fetch (failure logged, retried every 5s until loaded), then every 5 min
    stop(): void;
    get loaded(): boolean;
    readonly getKey: JWTVerifyGetKey; // passed to verifyAccessToken
  }
  ```
- **Ruling (plan level):** do not use `jose.createRemoteJWKSet`. It refetches on the request path once its cache ages out, and fails verification while auth-api is down. SD §1.1 requires verification to keep working through an auth-srv outage.
- Approach:
  - `getKey` resolves through `createLocalJWKSet(current)`;
  - on `errors.JWKSNoMatchingKey`, it triggers one refetch unless the last one happened less than 30s ago, then resolves once more;
  - a failed fetch keeps `current`.

- [ ] **Step 1: Write the failing tests.** Use a fake `fetchJwks` that counts calls and a controllable `nowMs`.
  - `verifies a token signed by a loaded key`.
  - `refetches on an unknown kid and accepts the rotated key`.
  - `refetches on an unknown kid at most once per 30s`: 100 forged-kid verifications cause exactly 1 extra fetch; after 30s, one more is allowed.
  - `keeps the last good set when a refresh fails`: the fetch rejects after load, and the old key still verifies.
  - `is not loaded until the first fetch succeeds`.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project unit src/agent/jwks-cache.spec.ts`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement `JwksCache`.**
- [ ] **Step 4: Run the tests and confirm they pass.**
  - Run: `pnpm vitest run --project unit src/agent/jwks-cache.spec.ts`
  - Expected: PASS.

### Task 4: ext_authz decision and feed policy

**Files:**
- Create:
  - `src/agent/feed-policy.ts`, `src/agent/feed-policy.spec.ts`;
  - `src/agent/authorize.ts`, `src/agent/authorize.spec.ts`.

**Interfaces:**
- Consumes:
  - Task 1 `verifyAccessToken`, `revocationClaimsOf`, `AccessTokenKeys`;
  - Task 2 `RevocationFeed.staleForMs`;
  - `RevocationMap.check`.
- Produces:
  ```ts
  // feed-policy.ts
  export const FEED_STALE_AFTER_MS = seconds(30);
  export function normalizePath(rawPath: string): string;         // strip query/fragment, percent-decode (invalid → keep raw), merge slashes, lowercase
  export function isFailClosed(path: string, prefixes: readonly string[]): boolean; // segment-boundary prefix match on normalizePath(path)
  // authorize.ts
  export type AuthzRequest = { authorization: string | undefined; path: string };
  export type AuthzDecision = { status: 200 | 401 | 503; headers: Record<string, string> };
  export type AuthzDeps = {
    keys: AccessTokenKeys; issuer: string; audience: string;
    map: RevocationMap; feedStaleForMs: (nowMs: number) => number; staleAfterMs: number;
    failClosedPrefixes: readonly string[]; nowMs: () => number; onFailOpen: (path: string) => void;
  };
  export function authorize(req: AuthzRequest, deps: AuthzDeps): Promise<AuthzDecision>;
  ```
- Decision order:
  1. Parse `Bearer <token>` (case-insensitive scheme, exactly one token, at most 4096 chars). Failure → 401 `WWW-Authenticate: Bearer error="invalid_token"`.
  2. `verifyAccessToken`; failure → the same 401.
  3. If the feed is stale (`feedStaleForMs(now) > staleAfterMs`) and the path is fail-closed → 503 with `retry-after: 1`. If the feed is stale on any other path → call `onFailOpen(path)` and continue.
  4. `map.check(revocationClaimsOf(token), now)`; `!ok` → 401 `token_stale`.
  5. 200 with the headers listed in Global Constraints.

- [ ] **Step 1: Write the failing tests.**
  - `feed-policy.spec.ts`: `normalizes paths before matching fail-closed prefixes`. With prefixes `['/admin', '/finance']`:
    - fail-closed: `/admin`, `/admin/`, `/admin/x?y=1`, `//admin/x`, `/Admin/x`, `/%61dmin/x`, `/finance/invoices`;
    - not fail-closed: `/administrator`, `/orders`, `/`.
  - `authorize.spec.ts` (real ES256 key, real `RevocationMap`):
    - `returns 200 with user/session headers and no org headers for a personal token`;
    - `returns org, pcv and pbits headers for an org-scoped token`;
    - `returns 401 token_stale for a revoked session`: the `www-authenticate` value equals the exact string from Global Constraints;
    - `rejects malformed Authorization headers with 401`: `undefined`, `''`, `Basic abc`, `Bearer`, `Bearer a b`, `bearer <valid>` (→ 200), and `'Bearer ' + 'a'.repeat(8192)`;
    - `fails closed with 503 on /admin when the feed is stale, fails open elsewhere and reports it`: `onFailOpen` is called once with `/orders`, and that call returns 200;
    - `still returns 401 for a bad token while the feed is stale`, so verification precedes policy.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project unit src/agent`
  - Expected: FAIL for the new specs; the `jwks-cache` spec stays PASS.
- [ ] **Step 3: Implement `feed-policy.ts` and `authorize.ts`.**
- [ ] **Step 4: Run the tests and confirm they pass.**
  - Run: `pnpm vitest run --project unit src/agent`
  - Expected: PASS.

### Task 5: Agent config, HTTP server and entry point

**Files:**
- Create:
  - `src/agent/agent-config.ts`, `src/agent/agent-config.spec.ts`;
  - `src/agent/http-snapshot-reader.ts`;
  - `src/agent/agent.ts`, `src/agent/main.ts`;
  - `src/agent/agent-imports.spec.ts`.
- Modify:
  - `package.json`: script `"agent:start": "node dist/agent/main.js"`;
  - `.env.example`: an agent section.

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces:
  ```ts
  // agent-config.ts — Zod over process.env
  export type AgentConfig = {
    AGENT_SOCKET_PATH?: string; AGENT_PORT: number /* default 9191, used when no socket path */;
    AGENT_ADMIN_PORT: number /* default 9901 */;
    AUTH_API_URL: string; INTERNAL_API_TOKEN: string /* min 32 */; REDIS_URL: string;
    JWT_ISSUER: string; JWT_AUDIENCE: string /* same defaults as env.schema */;
    AGENT_FAIL_CLOSED_PREFIXES: string[] /* comma list, default '/admin,/finance' */;
    AGENT_FEED_STALE_AFTER_MS: number /* default 30000 */; LOG_LEVEL: 'debug'|'info'|'warn'|'error' /* default info */;
  };
  export function parseAgentConfig(env: NodeJS.ProcessEnv): Result<AgentConfig, string>;
  // http-snapshot-reader.ts
  export class HttpRevocationSnapshotReader implements RevocationSnapshotReader {
    constructor(baseUrl: string, internalToken: string, timeoutMs?: number /* default 1000 */);
  }
  // agent.ts
  export type RunningAgent = { authzAddress: string | number; adminPort: number; stop(): Promise<void> };
  export function startAgent(config: AgentConfig, overrides?: { nowMs?: () => number }): Promise<RunningAgent>;
  ```
- `startAgent`:
  - Creates the Redis client, `RevocationMap`, `RevocationFeed` (`poll: { pruneEveryMs: seconds(5) }`, stream `REVOCATION_STREAM`), and a `JwksCache` that fetches `{AUTH_API_URL}/.well-known/jwks.json` with a 1s timeout.
  - Starts both, then listens:
    - authz server: every method and path → `authorize({ authorization: req.headers.authorization, path: req.url ?? '/' })`, empty body;
    - admin server: `GET /livez` → 200; `GET /readyz` → 200 when `jwks.loaded && feed.staleForMs(now) <= AGENT_FEED_STALE_AFTER_MS`, else 503; anything else → 404.
  - Before listening on `AGENT_SOCKET_PATH`, unlinks a leftover socket file.
  - `onFailOpen` logs at most one warn per 10s: `feed stale, failing open`.
  - `stop()` closes both servers, stops the feed and the JWKS cache, and disconnects Redis.
- `main.ts`:
  - `parseAgentConfig(process.env)`; on error, writes to stderr with exit code 1, like `src/main.ts`;
  - `startAgent`;
  - SIGTERM and SIGINT → `stop()`.
  - Loads `.env` only if `AGENT_ENV_FILE` is set. **Ruling (plan level):** the auth-srv `.env` carries signing keys, and the agent must not read it implicitly.

- [ ] **Step 1: Write the failing tests.**
  - `agent-config.spec.ts`:
    - `parses defaults and the prefix list`: `'/admin, /finance/'` → `['/admin', '/finance']`, with the trailing slash trimmed;
    - `rejects a short INTERNAL_API_TOKEN`;
    - `requires AUTH_API_URL and REDIS_URL`.
  - `agent-imports.spec.ts`: `the agent never loads Nest, TypeORM or pg`.
    - Walk the import graph from `src/agent/main.ts`, resolving relative and `#src/` specifiers, skipping `import type`, through `.ts` sources.
    - Assert that no specifier starts with `@nestjs/`, `typeorm`, or `pg`.
    - Also assert the walk visited `src/modules/revocation/infrastructure/revocation-feed.ts`, so the test cannot pass vacuously.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project unit src/agent`
  - Expected: FAIL, modules not found.
- [ ] **Step 3: Implement the files above.**
  - If the walk finds a forbidden import, for example `revocation-feed.ts` → `#src/shared/application/ports.js` pulling in something Nest, fix the import (type-only or a narrower module). Never fix it by weakening the test.
- [ ] **Step 4: Run the agent unit tests, typecheck, and build.**
  - Run: `pnpm vitest run --project unit src/agent && pnpm exec tsc --noEmit && pnpm build && ls dist/agent/main.js`
  - Expected: PASS, and the file exists.

### Task 6: Agent integration test

**Files:**
- Create: `test/integration/authz-agent.int-spec.ts`

**Interfaces:**
- Consumes:
  - Task 5 `startAgent`, `AgentConfig`;
  - `REVOCATION_STREAM` field format (6b);
  - `RevocationSnapshotResponse`.
- Setup:
  - **Fake auth-api:** an in-test `node:http` server on port 0. It serves `/.well-known/jwks.json` (switchable keys) and `/internal/revocations?snapshot=1` (a mutable entry list; 403 on a wrong token; can be switched to "down" = 503).
  - **Agent:** started with that URL, `AGENT_PORT: 0`, `AGENT_ADMIN_PORT: 0`, the real test Redis on a unique stream, and `AGENT_FEED_STALE_AFTER_MS: 1500`.
  - If `REVOCATION_STREAM` is not injectable, add an optional `stream` to `startAgent`'s overrides. That is not a ruling.

- [ ] **Step 1: Write the tests.**
  - `returns 200 with x-cornal headers for a valid token`.
  - `rejects a revoked session within 1s after XADD` (6b field format), with the `token_stale` header.
  - `falls back to the auth-api snapshot within 3s when Redis is unreachable`: the agent runs with `redis://127.0.0.1:1/0`, and the entry is added to the fake snapshot after startup.
  - `turns not ready and fails closed on /admin once both sources are down`:
    - Redis offline and the snapshot set to down after the first sync;
    - within 3s, `/readyz` is 503, `/admin/x` is 503, and `/orders` is 200.
  - `boots while dependencies are down and turns ready when they return`:
    - the fake API is down at start, and `/readyz` is 503;
    - once it is up, `/readyz` turns 200 within 6s (JWKS retry every 5s).
  - `accepts a token signed with a rotated key`: the fake JWKS switches to a new key, and the first request with the new `kid` returns 200.
- [ ] **Step 2: Run the tests.**
  - Run: `pnpm vitest run --project integration test/integration/authz-agent.int-spec.ts`
  - Expected: PASS. Because Tasks 1–5 already exist, this is a verification task.
  - Mutation check: temporarily make `authorize` skip `map.check`. Expected: the revoke tests FAIL. Then revert.

### Task 7: End-to-end against real auth-srv, plus docs

**Files:**
- Create: `test/e2e/authz-agent.e2e-spec.ts`
- Modify:
  - `docs/superpowers/plans/2026-11-26-cornal-auth-roadmap.md` (Phase 7 → 7a ✅ / 7b items);
  - `.claude/rules/architecture.md` (agent rule);
  - `CLAUDE.md` (`pnpm agent:start` line).

**Interfaces:**
- Consumes:
  - `createTestApp`, configured with `APP_ROLE: 'api'` and `INTERNAL_API_TOKEN` set, plus the worker modules as in `revocation-enforcement.e2e-spec.ts`;
  - `startAgent`.
- The app listens on port 0 (`await app.listen(0)`), and the agent's `AUTH_API_URL` points at it.
- If `createTestApp`'s `app.init()` blocks `listen`, call `app.listen(0)` after creation. Nest allows that.

- [ ] **Step 1: Write the tests.**
  - `agent rejects a remotely revoked device within 5s`:
    - log in on two devices; device A revokes device B through `DELETE /iam/me/sessions/:sid`; `relay()`;
    - poll the agent until 401, within 5000ms;
    - device A's token still gets 200 from the agent.
  - `agent rejects a suspended member within 5s with Redis unreachable for the agent`:
    - start a second agent with `REDIS_URL: 'redis://127.0.0.1:1/0'`;
    - suspend the member; `relay()`;
    - the agent returns 401 `token_stale` within 5000ms through the PG snapshot.
  - `agent headers match the token`: `x-cornal-org` equals the org id, and `x-cornal-pbits` equals the token's `pbits` claim.
- [ ] **Step 2: Run the tests.**
  - Run: `pnpm vitest run --project e2e test/e2e/authz-agent.e2e-spec.ts`
  - Expected: PASS.
- [ ] **Step 3: Update the docs.**
  - Roadmap Phase 7: tick the 7a items. Record the rulings:
    - `XREAD BLOCK` replaces `SUBSCRIBE` (as in 6b);
    - `feedStaleSince` becomes `staleForMs`;
    - `permission-bits.ts` already existed since Phase 5.
  - List the 7b items (Envoy, packaging, k6, Envoy + Redis-stopped check) as open.
- [ ] **Step 4: Run the full gate.**
  - Run: `pnpm format && pnpm lint && pnpm exec tsc --noEmit && pnpm test && pnpm test:int && pnpm test:e2e && pnpm build`
  - Expected: all green.
  - Boot smoke test: start `api` with `INTERNAL_API_TOKEN`, then run `AUTH_API_URL=http://localhost:3001 INTERNAL_API_TOKEN=… REDIS_URL=… node dist/agent/main.js`. `curl :9901/readyz` returns 200.
