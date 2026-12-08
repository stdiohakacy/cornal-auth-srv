# cornal-auth-srv — Implementation Roadmap (Master Checklist)

> **For agentic workers:** This is a master roadmap, not a bite-sized plan. Each phase below becomes its own plan file (`docs/superpowers/plans/YYYY-MM-DD-phase-N-<name>.md`) written with superpowers:writing-plans when that phase starts, then executed with superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `cornal-auth-srv` as the centralized multi-tenant IAM described in the design: email/password + Google login, TOTP MFA, refresh rotation with reuse detection, multi-org RBAC, revocation in under 5s, and audit logging. Verification runs off the hot path through `authz-agent`.

**Architecture:** One NestJS 12 ESM image runs as three roles (`login` | `api` | `worker`), plus a DB-less `authz-agent` sidecar behind Envoy `ext_authz`. Each module follows the hexagonal layout (domain / application / infrastructure / presentation). Writes go through `UnitOfWork`, and side effects after commit go through `@nestjs/outbox`.

**Tech Stack:** Node 24, NestJS 12, TypeScript 6 strict, TypeORM + PostgreSQL 17, PgBouncer, Redis 7, NATS JetStream, `jose`, `zod@4`, Vitest 4, oxlint `--type-aware`, Envoy.

**Spec:**
- `../../../../CORNAL_AUTH_SYSTEM_DESIGN.md`. Section references below are written as `SD§n`.
- `../../../../CORNAL_AUTH_ARCHITECTURE_PLAYBOOK.md`. Section references are written as `PB§n`.
- Verified reference code lives in both docs. Copy it, don't rewrite it.

## Global Constraints

Copied from the spec.

**Language and imports**
- Use Pure ESM. Relative imports end in `.js`. No barrel `index.ts`, no `require`, no `__dirname`.
- Write strict TypeScript with `noUncheckedIndexedAccess`. No `any`, no `!`. Casts are allowed only at trusted boundaries.

**Layering and dependency injection**
- `domain/` and `application/` must not import `@nestjs/*` or `typeorm`.
- Ports use Symbol tokens. A token's name is different from its type's name (`USER_REPOSITORY` / `UserRepository`).

**Domain model and persistence**
- IDs come from `crypto.randomUUIDv7()`. Passwords are hashed with `crypto.argon2` argon2id, m=19456, t=2, p=1, tagLength=32, stored as a PHC string.
- Expected failures return `err(DomainError)` with a string `code`. Bugs are thrown. The HTTP mapping lives in a single `satisfies Record<ErrorCode, HttpStatus>` table.
- Every DB write happens inside `uow.run()`. Optimistic locking uses `UPDATE … WHERE version = n`. Argon2 runs outside the transaction.

**Tokens**
- Access token: ES256, TTL **600s**. Claims: `iss aud sub sid jti iat exp auth_time amr org mid uv mv ov pcv pbits`.
- Refresh token: opaque `<sid>.<base64url(32B)>`. Store only its sha256. Keep `prev_refresh_hashes` up to **5**. Grace window is **10s**.
- Revocation entry TTL = access TTL + 60s skew (**11 min**). Outbox relay `pollInterval: '250ms'`. Agent `XREAD` every **1s**, PG snapshot fallback every **2s**. Fail-closed when the feed is stale for more than **30s** on sensitive routes.
- Lockout after **5** failures for **15 min**. TOTP: 6 digits, 30s step, ±1 step tolerance, **10** recovery codes. MFA challenge TTL **5 min**, **5** attempts.
- One-time tokens: sha256 hash, single use, password reset TTL **30 min**.

**Dependencies, tests and git**
- Forbidden dependencies: `uuid lodash moment dotenv bcrypt* passport* jsonwebtoken cls-hooked class-validator @nestjs/cqrs`. Every dependency must pass pnpm `minimumReleaseAge` (14 days).
- Test tiers: domain and application `*.spec.ts` without Nest or a DB; `test/integration/*.int-spec.ts` against real Postgres; `test/e2e/*.e2e-spec.ts` against the full app.
- No commit or push without the user's approval.

## Review Focus

Each item below must get a test in the phase that owns it.

1. **Two concurrent refreshes with the same token** → exactly 1 succeeds, the other gets 409, and the session is not revoked (grace). Owner: Phase 4.
2. **A token that holds the correct `sid` but a wrong secret** (not in the current or previous hashes) → 401 only, **no** revoke. Prevents a DoS by anyone who only knows the `sid`. Owner: Phase 4.
3. **Cross-tenant:** a token for org A calls a route with `:orgId = B` → 403. Assigning org B's custom role to a membership in org A → domain err plus a trigger rejection. Owner: Phase 5.
4. **Revocation events arriving out of order or duplicated** (old version after new, the same event twice) → the agent keeps the strictest entry. Owner: Phase 6 (the `RevocationMap` tests already exist).
5. **A login burst exceeding the gate** → requests above `maxConcurrent + maxQueued` get 503 with `Retry-After`. Event loop delay p99 stays under 10ms. A nonexistent email takes as long as a wrong password (dummy hash). Owner: Phase 3.

---

## Dependency Graph

```
P0 Foundation ─► P1 Shared kernel ─► P2 Persistence & Outbox ─┬─► P3 Identity ─► P4 Session & Tokens ─┬─► P5 Org & RBAC ─► P6 Revocation ─► P7 authz-agent + SDK
                                                              │                                       ├─► P8 MFA
                                                              │                                       └─► P9 Google OIDC
                                                              └─► P10 Audit (can start right after P2; consumes events from P3+)
P11 Ops / NFR runs alongside from P4 onward; full load tests after P7.
```

**MVP (internal login works):** P0 → P4. **Feature complete:** P0 → P10. **Production ready:** P11.

---

## Phase 0 — Foundation & tooling ✅

> Done — detailed plan: `2026-11-26-phase-0-foundation.md`.

Ref: PB§6, SD§3.1

- [ ] Tighten `tsconfig.json`: add `verbatimModuleSyntax`, `noImplicitOverride`, `exactOptionalPropertyTypes` (verified to be compatible with the shared kernel).
- [ ] Update `.oxlintrc.json` following PB§6:
  - `no-explicit-any: error`, `no-non-null-assertion`, `consistent-type-imports`, `only-throw-error`, `return-await`, `import/no-cycle`.
  - `no-restricted-imports` for `domain/` and `application/`.
  - Check each rule name against the installed oxlint version.
- [ ] `vitest.config.ts` → `test.projects`:
  - `unit`: `src/**/*.spec.ts`
  - `integration`: `test/integration/**/*.int-spec.ts`, `fileParallelism: false`
  - `e2e`
- [ ] Add `docker-compose.yml`: PostgreSQL 17, PgBouncer (transaction mode), Redis 7, NATS JetStream. Add `.env.example` with every variable in `EnvSchema`.
- [ ] Config (PB§4.2):
  - `src/config/env.schema.ts` (Zod 4) and `config.module.ts` exporting `APP_CONFIG`.
  - Start with `node --env-file`, no `dotenv`.
  - Add `APP_ROLE: 'login' | 'api' | 'worker'`, plus the Redis, NATS and JWT key variables.
- [ ] `src/main.ts` + `AppModule.forRole(role)`: build the module set per role (SD§3.1). Delete the sample `AppController` and `AppService`.
- [ ] Wire `pnpm test:int` + a CI pipeline that runs lint → tsc → unit → integration (with compose services).
- [ ] Add architecture rules: `.claude/rules/architecture.md` (PB§6), referenced from `CLAUDE.md`.

**Done when:**
- `pnpm lint && pnpm exec tsc --noEmit && pnpm test` pass.
- `docker compose up` brings up all 4 services as healthy.
- The app starts with `APP_ROLE=api` and fails fast on an invalid env.

## Phase 1 — Shared kernel ✅

> Done — detailed plan: `2026-11-26-phase-1-shared-kernel.md`.

Ref: PB§2, PB§3.3, PB§4.2

- [ ] Copy the verified files into `src/shared/domain/`: `id.ts result.ts domain-error.ts guard.ts value-object.ts entity.ts aggregate-root.ts domain-event.ts watched-list.ts`. Copy their specs too.
- [ ] Copy `src/shared/application/ports.ts` (`RepositoryPort`, `Mapper`, `UNIT_OF_WORK`/`UnitOfWork`, `CLOCK`/`Clock`). Add `SystemClock`.
- [ ] `src/contracts/error-codes.ts`: one shared catalog for `IDENTITY.* SESSION.* ACCESS.* ORG.* MFA.* COMMON.*`. Make the domain errors use it.
- [ ] Request context (PB§3.3): `RequestContext` (native ALS) + `RequestContextMiddleware`. Validate `x-request-id` against `^[\w-]{8,64}$`. Read IP from `X-Forwarded-For` only when the request comes from a trusted proxy.
- [ ] HTTP:
  - `AppExceptionFilter`: a single filter returning RFC 9457 `problem+json` with `code` and `requestId`. Unknown errors become 500 with no message leak.
  - `error-status.ts` using `satisfies`.
  - `unwrap.ts`.
  - Global `StandardSchemaValidationPipe`, fail-closed when a route has no schema.
- [ ] Logger: `nestjs-pino` with `redact` for `password token refreshToken authorization cookie code`.

**Done when:**
- The unit tests for the kernel pass.
- An e2e test of a dummy route that returns an unmapped error shows a `problem+json` body containing `requestId`, and does **not** contain the message.

## Phase 2 — Persistence, Unit of Work & Outbox ✅

> Done — detailed plan: `2026-11-26-phase-2-persistence.md`.

Ref: PB§3, SD§2

- [ ] Install `typeorm @nestjs/typeorm pg @nestjs/outbox` (they must pass the 14-day release age).
- [ ] DataSource:
  - Explicit `entities`, `synchronize: false`, migrations run as a deploy step.
  - Two DataSources: `primary` (through PgBouncer) and `replica`.
  - Pool `max: 5`.
- [ ] Migration `0001_init`: the full DDL from SD§2.2.
  - **Run `psql -f` on PG 17 first** (this DDL has never been executed).
  - Add the cross-tenant trigger on `membership_roles`.
  - Create audit partitions for the current month and the next two.
- [ ] `TransactionContext` + `TypeOrmUnitOfWork`:
  - `ROLLBACK` → `class RollbackSignal extends Error`.
  - Join the outer transaction when one is active.
  - `pullEvents()` → `outbox.add(manager, …)` → `notify()`.
- [ ] `ConcurrencyConflict` (maps to 409) and mapping of PG `23505` unique violations into a domain conflict.
- [ ] `OutboxModule.forRootAsync`:
  - `PostgresOutboxStore` with `fromTypeOrm`.
  - Relay `pollInterval '250ms'`, enabled for the `api`, `login` and `worker` roles.
  - Dead-letter alerting.
- [ ] Integration test harness: one schema per test file, `migrate` → test → drop.

**Done when:** these integration tests pass:
- `uow.run` returning `ok` → rows committed and outbox messages present.
- Returning `err` → no rows and no messages.
- `throw` → rollback.
- Nested `run` → a single transaction.
- Two concurrent updates on the same version → one `ConcurrencyConflict`.

## Phase 3 — Identity: register, verify email, password login, reset ✅

> Done — plans: `2026-11-26-phase-3a-identity.md`, `2026-11-26-phase-3b-password-email.md`. "Change password while logged in" moved to Phase 4 (needs AccessTokenGuard + step-up).

Ref: SD§3.3, SD§3.5, PB§2.4–2.5

- [ ] Domain:
  - `User` (PB§2.4) + `Email` + `identity.errors.ts`.
  - Add `emailVerifiedAt`, `tokenVersion`, `verifyEmail()`, `changePassword()` (bumps `tokenVersion`, raises an event).
- [ ] `Argon2PasswordHasher` (PB, verified) + `DUMMY_ARGON2_HASH` constant computed at boot.
- [ ] Security module:
  - `HashAdmissionGate` (SD§3.3, verified). Set `maxConcurrent = UV_THREADPOOL_SIZE`, `maxQueued = 2 × maxConcurrent`.
  - Run with `UV_THREADPOOL_SIZE` = vCPU in the login deployment.
- [ ] `RedisRateLimiter`: sliding window in Lua, keys `ip`, `email_hash`, `ip+email_hash`. Plus `RateLimitGuard`/`@RateLimit()`. When Redis is down, fall back to a stricter in-process token bucket.
- [ ] Failed-login counter in Redis. Write to PG only on lockout (5 failures / 15 min).
- [ ] Use cases:
  - `RegisterUser` (+ `one_time_tokens(email_verify)` + event) and `VerifyEmail` (atomic consume).
  - `VerifyCredentials` (exported façade for the session module; follow the SD§3.3 order).
  - `RequestPasswordReset` (always returns 202) and `ResetPassword` (revoke all + bump `token_version`).
- [ ] HIBP k-anonymity check (fail-open, 1s timeout) when registering or changing a password.
- [ ] Email sender port + an outbox consumer `email-sender` (log adapter in dev).
- [ ] Controller `/auth/register`, `/auth/verify-email`, `/auth/password/forgot`, `/auth/password/reset`, with Zod schemas in `contracts/`.

**Done when:**
- Unit tests pass for lockout, dummy-hash timing, and the gate shedding load.
- Integration tests pass for register → verify → login credentials, and a reset that revokes sessions.
- A benchmark shows event loop delay p99 under 10ms with 50 concurrent logins.

## Phase 4 — Session & tokens (MVP) ✅

> Done — plans: `2026-11-27-phase-4a-session-tokens.md`, `2026-11-27-phase-4b-devices-password.md`. StepUpGuard (amr/auth_time) moves to Phase 8 with MFA. Re-evaluate `@nestjs/authentication` (first-party, 0.x at the time) before Phases 8–9.

Ref: SD§3.4, SD§4.1, PB§4.3

- [ ] Signing keys:
  - Load PKCS#8 P-256 keys from KMS or a secret, with `kid`.
  - Support the current key and the previous key for rotation.
  - `JoseTokenIssuer` (`SignJWT`) and `/.well-known/jwks.json` (`exportJWK`, `Cache-Control: max-age=300`).
- [ ] `Session` aggregate:
  - Replace `previousRefreshHash` with `prevRefreshHashes` (max 5).
  - Add `amr`, `authTime`, `activeOrgId`, `ip`, `userAgent`, `lastActiveAt`.
  - Grace rule: hash at `prev[0]` and `rotatedAt` within 10s → `RefreshConflict` (no revoke).
- [ ] `TypeOrmSessionRepository`: rotation runs as a single SQL `UPDATE` (SD§2.4), and `affected = 0` → 409.
- [ ] Use cases:
  - `Login`: `VerifyCredentials`, then either an MFA challenge (placeholder until P8) or start a session.
  - `Refresh`: rotate, update `last_active_at`, issue a new access token.
  - `Logout`.
  - `ListDevices` (replica).
  - `RevokeSession` and `RevokeAllSessions`.
- [ ] Refresh cookie: `HttpOnly; Secure; SameSite=Strict; Path=/auth/refresh`. Mobile clients send the refresh token in the body.
- [ ] `AccessTokenGuard` (global, `@Public()` to opt out): verify with the local key and put the actor into `RequestContext`. Revocation check is a placeholder until P6.
- [ ] Controllers `/auth/login`, `/auth/refresh`, `/auth/logout`, `/iam/me/sessions` (GET, DELETE one, DELETE all).
- [ ] `ChangePassword` (moved from Phase 3): authenticated + step-up, reuses `User` password change → `identity.user.password_changed { reason: 'change' }`.
- [ ] Session revocation consumer for `identity.user.password_changed` (revoke all sessions of the user).

**Done when:**
- Every case in Review Focus #1 and #2 has a test.
- An e2e test covers login → refresh ×3 → reuse of an old token → the whole session is revoked.
- A test shows the device list returns IP, UA and `last_active_at`.

## Phase 5 — Organizations, memberships & RBAC ✅

> Done — detailed plans: `2026-11-27-phase-5a-orgs-rbac.md` (code catalog synced to DB, orgs + owner membership, org claims `org/mid/mv/ov/pcv/pbits`, login default org, switch org, `PermissionsGuard`, permission-catalog endpoint) and `2026-11-27-phase-5b-members-roles.md` (invitations via `one_time_tokens(org_invite)` minted by the worker, accept with matching verified email, custom-role CRUD with `authz_epoch` bump, member role/status changes with `authz_version` bump, remove member, no-escalation and last-owner rules). Deviations: catalog served at `/.well-known/permission-catalog.json` (not `/internal`); no Redis pbits cache yet (computed per issue); `StepUpGuard` moves to the MFA phase.

Ref: SD§2, SD§3.2, SD§3.4

- [ ] Domain:
  - `Organization` (`authzEpoch`, `mfaRequired`).
  - `Membership` (`authzVersion`, `assignRole()` guarding cross-tenant assignment, `suspend()`).
  - `Role` with `PermissionSet extends WatchedList<Permission>`.
- [ ] Permission catalog:
  - Seed migration for `permissions` (append-only `bit_index`).
  - Endpoint `GET /internal/permission-catalog` with ETag on `pcv`.
- [ ] `permission-bits.ts` (SD§3.4, verified) into `src/sdk/`. Compute `pbits` on token issue, with Redis cache `perm:membership:{mid}:{mv}:{ov}`.
- [ ] Add `org mid uv mv ov pcv pbits` to the token issuer.
- [ ] `SwitchOrganization` (`POST /auth/session/organization`): active membership, `mfa_required` → 403 `mfa_step_up_required`. No refresh rotation.
- [ ] `PermissionsGuard` + `@RequirePermissions()` + an **org match check against `:orgId`**. Add `StepUpGuard` + `@RequireRecentAuth()`.
- [ ] Use cases and controllers for `/iam/orgs` CRUD, invitations (`one_time_tokens(org_invite)`), member list (replica), role CRUD, and assign/unassign roles. Each change bumps `authzVersion` or `authzEpoch`.

**Done when:**
- Review Focus #3 has tests.
- A user in 2 orgs can switch org and receives the correct `pbits`.
- Deleting a role that is still assigned → 409.

## Phase 6 — Revocation pipeline ✅

Ref: SD§1.2, SD§4.2

> 6a done — plan `2026-11-28-phase-6a-revocation-pipeline.md`. The port is `REVOCATION_ISSUER` (shared kernel). Lockout never revokes (an attacker must not sign the user out); admin lock gets a trigger when that use case exists. Suspend revokes only the membership. RevocationMap in the guard, cleanup cron and lag metric → 6b.
>
> 6b done — plan `2026-11-28-phase-6b-revocation-enforcement.md`. `src/sdk/revocation-map.ts` (keeps the later expiry on replace). `RevocationFeed` (login/api): PG snapshot at start, `XREAD BLOCK 1s` on its own connection, PG snapshot every 2s while Redis is down. A stale token gets 401 `token_stale`; after a suspend, refresh succeeds without the org and org routes answer 403.

- [x] `revocation/` module: an `IssueRevocation` port, called inside `uow.run()` by the use cases. It writes `revocation_events` and an outbox message `revocation.issued`.
- [x] Wire all triggers (SD§4.2 table):
  - Lock user and reset/change password → `user`.
  - Logout and remote revoke → `session`.
  - Role changes and suspend → `membership`.
  - Custom role permission changes → `org`.
- [x] Consumer `revocation-fanout` (worker): `XADD revocations MAXLEN ~ 100000` + `PUBLISH revocations`.
- [x] `GET /internal/revocations?snapshot=1`: reads `revocation_events WHERE expires_at > now()` from PG. Internal network or mTLS only, plus the `x-internal-token` shared secret (`INTERNAL_API_TOKEN`).
- [x] Copy `RevocationMap` (SD§1.2, verified) into `src/sdk/` or a shared module. Use it inside auth-srv's `AccessTokenGuard`, which subscribes to the same feed (reads the stream with `XREAD BLOCK`).
- [x] Cron job (`@nestjs/schedule`) that cleans up expired `revocation_events` (no lock: idempotent; `@nestjs/locks` 0.0.6 has no Redis store, deferred to P10).
- [x] Metric: `revocation_lag_ms`, measured from commit to apply (log-based + `RevocationFeed.lastLagMs`; exporter in P11).

**Done when:**
- ✅ An integration test shows: suspend member → old token rejected by the guard within 1s → refresh returns 403 (`revocation-enforcement.e2e-spec.ts`).
- ✅ Review Focus #4 has tests (`src/sdk/revocation-map.spec.ts`).
- ✅ Killing the worker right after commit still delivers within 1s (via another relay) (`revocation-relay-failover.int-spec.ts`).

## Phase 7 — authz-agent, Envoy & SDK

Ref: SD§1.1–1.3

> ✅ **7a + 7b done.**
> - Plans: `2026-11-28-phase-7a-authz-agent.md` (agent core) and `2026-11-28-phase-7b-gateway-envoy.md` (Envoy, container, k6).
> Rulings:
> - `XREAD BLOCK 1s` replaces `SUBSCRIBE`, as in 6b;
> - `feedStaleSince` became `RevocationFeed.staleForMs(now)`, the same feed code as auth-srv, now framework-free;
> - `permission-bits.ts` already existed since Phase 5;
> - the JWKS cache is our own, not `createRemoteJWKSet`, because that one refetches on the request path and fails while auth-api is down.

**7a**
- [x] `src/agent/main.ts`: `node:http`, no Nest DI and no DB (an import-graph test guards this).
  - Listens on a UDS (`AGENT_SOCKET_PATH`) or TCP `AGENT_PORT`.
  - Entry `pnpm agent:start` = `dist/agent/main.js`.
- [x] `jwks-cache.ts`: `createLocalJWKSet`, refreshed in the background every 5 minutes, or on an unknown `kid` (at most once per 30s). Keeps the last good set when a fetch fails.
- [x] Revocation feed: `XREAD BLOCK 1s` with a cursor. On Redis errors it falls back to the auth-api snapshot every 2s. `prune()` every 5s. Tracks `staleForMs`.
- [x] ext_authz handler: verify → `check` → 200 with `x-cornal-user/session/org/pcv/pbits`, or 401 `token_stale`.
- [x] Per-route-prefix policy:
  - `fail-closed` (503) for `AGENT_FAIL_CLOSED_PREFIXES` (default `/admin,/finance`) when the feed has been stale for more than 30s;
  - otherwise `fail-open` with a throttled warning;
  - paths are normalized before matching.
- [x] SDK `src/sdk/verify-access-token.ts` (shared with `JoseTokenService`) + `permission-bits.ts`, with no Nest imports.
- [x] Agent readiness `/readyz` on the admin port (`AGENT_ADMIN_PORT`): JWKS loaded and feed not stale.

**7b**
- [x] `deploy/envoy/envoy.yaml` (Envoy v1.39.6):
  - `ext_authz` HTTP over UDS, timeout 50ms, `failure_mode_allow: false`, `status_on_error: 503`;
  - a circuit breaker on the agent cluster (256 / 128 / 256);
  - a Lua filter, first in the chain, **strips client `x-cornal-*` headers** on every route;
  - `/internal/*` is answered 404 at the edge;
  - ext_authz is off for `/auth/*` and `/.well-known/*`;
  - `normalize_path` and `merge_slashes`;
  - upstream DNS is `V4_ONLY`, because `host.docker.internal` also resolves to IPv6.
- [x] `Dockerfile`: one build, targets `auth-srv` and `authz-agent`, running as user `node`.
  - The agent socket is mode `0o666` inside a volume shared only with Envoy, because Envoy runs as another uid.
  - `AGENT_WORKERS` (node:cluster, default = CPU count) runs N processes on the same socket. The primary replaces any worker that dies.
- [x] Compose profiles:
  - `gateway`: `redis-gw`, `authz-agent`, `envoy`, `echo`;
  - `bench`: `authz-agent-tcp`, `k6` 2.3.0.
- [x] `pnpm test:gateway` (`test/gateway/*.gw-spec.ts`): 9 tests through Envoy covering header spoofing, `/internal`, public routes, revoke, revoke with Redis stopped, agent down → 503, and a worker crash.
- [x] `pnpm bench:agent` (`scripts/bench/run-bench.mjs`, k6 in compose).

**Done when:**
- [x] (7a) After a revoke, the agent returns 401 in under 5s, including when it cannot reach Redis (PG snapshot path). Covered by `test/e2e/authz-agent.e2e-spec.ts`.
- [x] (7b) A k6 run against the agent reaches 10k RPS with p99 under 30ms.
  - Measured on Docker Desktop with 10 vCPU and `AGENT_WORKERS=2`: **~9,990 req/s, p99 3.2–4.5ms**, p95 1.2–1.5ms, median ~0.45ms, 0% errors. One run straight after the full test suite gave p99 27ms: the machine was still loaded.
  - Through Envoy → agent → echo: ~9,990 req/s, p99 16–17.6ms, with 0.06–0.34% 503 (ext_authz timeouts while k6, Envoy, echo and the agents share the VM).
  - A single process saturates (ELU ~85%) and returned 0.6–18% 503 through Envoy. That is why there are multiple workers.
- [x] (7b) The under-5s check through Envoy, with Redis stopped. Covered by `test/gateway/envoy.gw-spec.ts`.

> **Redis partitions:** the feed's blocking connection has a `commandTimeout` (block + 500ms). A peer that vanishes without FIN/RST therefore falls back to the snapshot in ~3s, instead of leaving XREAD waiting forever.

> **Key rotation runbook:**
> - The agent refetches JWKS on an unknown `kid` at most once per 30s.
> - Publish the next key as the *second* entry of `JWT_SIGNING_KEYS` at least 5 minutes before promoting it to first. Every agent then already has it from its scheduled refresh.

## Phase 8 — MFA (TOTP)

Ref: SD§3.5

> ✅ **8a + 8b done.**
> - Plans: `2026-11-28-phase-8a-mfa-enrollment.md` and `2026-11-28-phase-8b-mfa-login.md`.
> - 8b rulings:
>   - `amr` follows RFC 8176: TOTP = `pwd,otp,mfa`, recovery code = `pwd,mfa`; MFA orgs check `mfa`;
>   - login returns `{mfaRequired, challengeId, expiresIn}` for enrolled users;
>   - `PATCH /iam/orgs/:orgId/settings` (`org:manage`) was added so `mfa_required` can be turned on;
>   - `mfa.totp.disabled` stays in-process until P10.
> Rulings:
> - enrollment state comes from `mfa_factors`, and `users.mfa_enabled` is unused;
> - `mfa.totp.enrolled` stays in-process until the P10 audit consumer registers it.

**8a**
- [x] TOTP using RFC 6238 on `node:crypto` HMAC-SHA1, 6 digits / 30s / ±1 (`src/modules/mfa/domain/totp.ts`). Tested against the RFC 6238 vectors.
- [x] Encrypt the secret with AES-256-GCM, AAD = `user_id`, plus `key_id` for key rotation.
  - Keys: `MFA_ENCRYPTION_KEYS` (JSON `[{kid,key}]`, index 0 encrypts).
  - Required in production. Outside production a fixed, public dev key is used.
- [x] Enroll (`POST /iam/me/mfa/totp` returns the `otpauth://` URI and the base32 secret) → confirm with a code (`/confirm`) → 10 recovery codes stored as HMAC (`MFA_RECOVERY_CODE_KEY`). Status at `GET /iam/me/mfa`.
- [x] Anti-replay with `UPDATE … WHERE last_used_step < $step`. Recovery codes are single use (`used_at IS NULL`). The façade `VerifyMfaCodeUseCase` serves 8b.

**8b**
- [x] MFA challenge in Redis (5 min, 5 attempts counted before the check, bound to `userId` + sha256(user agent | client type)). `Login` returns it, and `POST /auth/mfa/verify` finishes the login.
  - A password change in between voids the challenge.
  - Redis stores only the hash of the challenge id.
- [x] Disabling MFA (`DELETE /iam/me/mfa/totp`) requires step-up (a current code or a recovery code). In one transaction it deletes the factor and the codes, bumps `token_version` with a `user` revocation, and raises `mfa.totp.disabled` (for audit in P10).
- [x] `org.mfa_required` is honoured on login, verify, switch-org and refresh. `PATCH /iam/orgs/:orgId/settings` turns it on, with an epoch bump and an `org` revocation, so the org tokens of sessions without a second factor stop working within 1s.

**Done when:**
- [x] The RFC vectors pass.
- [x] Reusing the same code within one step → rejected, including the code that confirmed enrollment.
- [x] Using a recovery code twice → rejected.

## Phase 9 — Google OIDC & account linking ✅

Ref: SD§3.5

- [x] Authorization Code + PKCE (S256) + `state` + `nonce`, stored in Redis for 10 minutes and bound to a browser cookie.
- [x] Verify `id_token` with `jose.createRemoteJWKSet(googleCerts)`, checking `iss`, `aud`, `nonce` and `exp`.
- [x] Linking rules 1–4 (SD§3.5):
  - Auto-link only when both sides have a verified email.
  - Otherwise require logging in to the existing account, then link with step-up.
  - Unlinking requires that at least one other login method remains.
- [x] Endpoints `/auth/oidc/google/start`, `/auth/oidc/google/callback`, `/iam/me/identities` (list, link, unlink).

**Done when:** these test cases pass (`test/e2e/google-oidc.e2e-spec.ts`):
- [x] Existing identity → login.
- [x] Matching email with both sides verified → auto-link plus a notification email.
- [x] Matching email that is unverified on one side → no link.
- [x] Unlinking the last remaining method → rejected.

## Phase 10 — Audit ✅

Ref: SD§2.3, SD§3.3

- [x] NATS JetStream transport for the outbox, with a `route` for `audit.*` (10a: a hand-written `JetStreamTransport` with `js.publish` + `Nats-Msg-Id`, since `ClientProxyTransport` over `ClientNats` is core NATS without broker acks). Domain events for other services: when a consumer service exists.
- [x] `AuditRecorder` for events that have no aggregate (failed logins), which also writes to the outbox.
- [x] `audit-writer` consumer:
  - Batches of ≤ 500 rows or ≤ 200ms, multi-row `INSERT … ON CONFLICT DO NOTHING`.
  - Metadata comes from outbox headers.
- [x] Map **every** sensitive event in the requirements:
  - Login success and failure, password change, MFA on and off.
  - Session revocation, reuse detected.
  - Role and membership changes, account linking.
- [x] Partition maintenance job:
  - Create partitions 2 months ahead.
  - Alert when `audit_logs_default` is not empty.
  - Detach partitions older than 13 months.
- [x] `GET /iam/orgs/:orgId/audit` (replica, cursor pagination, `audit:read`).

> 10a done — plan `2026-11-29-phase-10a-audit-pipeline.md`; 10b done — plan `2026-11-29-phase-10b-audit-query.md`.

**Done when:**
- [x] Each event type in the requirements produces exactly one audit row, even when the consumer runs twice.
- [x] The query uses `audit_logs_org_idx` (check with `EXPLAIN`; `test/integration/audit-query.int-spec.ts`).

## Phase 11 — Ops & NFR verification ✅ (staging items open)

Ref: SD§0.2, SD§1.3, SD§5

> 11a done — plan `2026-11-29-phase-11a-observability-hardening.md` (metrics, Redis-only flows → 503, security tests). 11b done — plan `2026-11-29-phase-11b-load-chaos.md` (k6, chaos, NFR report). 11c = Kustomize manifests + HA configs + runbooks.

- [x] Deployment manifests (11c: `deploy/k8s/`, `pnpm deploy:check`): `auth-login` (HPA CPU 50%, `UV_THREADPOOL_SIZE`), `auth-api`, `auth-worker`, the agent sidecar on gateway pods. Set PDB, 3 AZs, `maxUnavailable=0`.
- [x] PgBouncer x2 (transaction mode, 40 server connections). PG primary + sync standby + replica. Redis with Sentinel. NATS with 3 nodes.
- [x] Observability (11a: `docs/ops/metrics.md`):
  - Event loop delay, `HashAdmissionGate.stats`, 503 rate.
  - `revocation_lag_ms`, agent `feedStaleSince`.
  - Outbox backlog and dead letters, refresh 409 rate, `reuse_detected` rate.
- [x] Load tests (k6) (11b: `docs/ops/nfr-report.md`, `pnpm bench:auth`):
  - 10k RPS verify through Envoy.
  - Login burst of 150 RPS with p99 under 300ms.
  - Refresh at 250 RPS.
- [x] Chaos tests (11b: `pnpm test:chaos`; PG failover promotion → 11c runbook): kill Redis, fail over the PG primary, kill auth-login and the worker. Check against the SD§1.3 table.
- [x] Security tests (11a: `docs/security-test-matrix.md`): brute force, credential stuffing (CAPTCHA trigger), refresh replay, TOTP replay, cross-tenant IDOR, `x-cornal-*` header spoofing.
- [x] Runbooks (11c: `docs/ops/runbooks/`):
  - Rotate the JWT key (routine and emergency).
  - Mass revocation.
  - Redis outage.
  - Approval of the fail-open policy.

**Done when:** every NFR in the SD table is measured and recorded, and the runbooks have been rehearsed once.

> 11c done — plan `2026-11-29-phase-11c-deploy-runbooks.md`. Rehearsed locally: JWT rotation (routine + emergency), mass revocation, Redis outage + Sentinel failover, PG outage (app side). Still open: CloudNativePG promotion on staging, and the fail-open policy sign-off.

---

## Decisions to make before or while starting

| Decision | Needed by | Default proposed in the design |
|---|---|---|
| Fail-open policy when the agent's feed is stale for more than 30s | P7 | Fail-closed for `/admin/*` and finance routes, fail-open elsewhere |
| Where JWT keys and the pepper are stored (KMS, Vault, env) | P4 | KMS or a secret manager; env only in dev |
| Gateway: Envoy or an existing gateway | P7 | Envoy with `ext_authz` |
| Email provider | P3 | Port + log adapter; choose a provider later |
| HTTP adapter: Express (current) or `@nestjs/platform-node` | P0 | Keep Express until profiling shows a need |
