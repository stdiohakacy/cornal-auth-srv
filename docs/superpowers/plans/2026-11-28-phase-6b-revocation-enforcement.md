# Phase 6b — Revocation enforcement (map, feed, guard, cleanup) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (chosen for this project: inline, one session) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** auth-srv's own `AccessTokenGuard` rejects a revoked access token within 1s of the commit (401 `token_stale`). Expired `revocation_events` rows are cleaned up, and the commit→apply lag is observable.

**Architecture:**
- **The map.** `RevocationMap` (SD §1.2, verified) moves to `src/sdk/`, which is Nest-free, so the Phase 7 authz-agent reuses it unchanged.
- **The feed.** `RevocationFeed` runs in every role that mounts `AccessTokenGuard` (`login`, `api`) and keeps the map current.
  - **On start and after any Redis error:** it reads the stream's last id, loads the PG snapshot, then reads the stream from that id. Entries in the overlap are applied twice, which is harmless because `apply` is idempotent.
  - **Steady state:** `XREAD BLOCK 1000` on a dedicated connection. A new entry arrives as soon as it is added, and a gap catches up from the cursor.
  - **While Redis is down:** it polls the PG snapshot every 2s.
- **The guard** checks the map after verifying the signature.
- **Cleanup.** A worker `@Interval` job deletes expired rows in batches.
- **Lag.** It is measured at apply time from the `issuedAtMs` stream field.

**Tech Stack:**
- NestJS 12, ioredis (`duplicate()` of the global `REDIS` client), TypeORM raw SQL, `@nestjs/outbox`.
- `@nestjs/schedule@12.0.4` (new, published 2026-11-13: passes the 14-day age), Vitest.

**Spec:**
- `../CORNAL_AUTH_SYSTEM_DESIGN.md`: §1.2 (RevocationMap, token_stale), §1.3 (Redis down → PG snapshot every 2s), §4.2 (time budget).
- Roadmap Phase 6 (items 5–7 and "Done when").
- Phase 6a plan: `2026-11-28-phase-6a-revocation-pipeline.md`.

## Global Constraints

- Pure ESM, `.js` imports, `#src/...` for `../../`+. No `any`, no `!`, `as` only at trusted boundaries. No barrel files.
- `src/sdk/` stays Nest-free: no `@nestjs/*`, no ioredis, no typeorm.
- Revocation entry TTL = access TTL + 60s (11 min). Agent cadence: `XREAD` every **1s**, PG snapshot fallback every **2s**.
- Version-based, never timestamp-based. `minVersion: null` = outright.
- Durations come from `shared/domain/duration.ts`. Providers are wired with `provideClass`. Every DB write happens inside `uow.run()`.
- A new package must pass pnpm `minimumReleaseAge` (14 days). Never add it to `minimumReleaseAgeExclude`.
- Do not commit or push: the user commits.

## Decisions taken in this plan (ledger them as rulings if you deviate)

1. **No `@nestjs/locks` in 6b.**
   - Version 0.0.6 ships only `InMemoryLockStore`, so a Redis `LockStore` (Lua acquire/renew/release + fencing counter) would have to be hand-written.
   - The cleanup `DELETE ... WHERE expires_at <= now()` is idempotent, so two workers running it together is harmless.
   - Locks come back with the first job that is not idempotent (Phase 10 partition maintenance).
2. **auth-srv reads the stream (`XREAD BLOCK`) instead of subscribing to pub/sub.** One mechanism gives both push latency and catch-up; pub/sub stays for agents.
3. **`revocation_lag_ms` is logged, not exported.** There is no metrics stack yet, so the feed logs `{ lagMs }` at debug per entry and keeps `lastLagMs`. An exporter arrives in Phase 11 (Ops).
4. **A stale token answers 401 `SESSION.INVALID`** with `WWW-Authenticate: Bearer error="invalid_token", error_description="token_stale"`, as in SD §1.2. Clients already refresh on 401.
5. **"Refresh returns 403" means:** after a suspend, refresh still succeeds but the new token carries no org (current Phase 5 behaviour). The org-scoped call made with that new token, and `POST /auth/session/organization`, both answer 403.
6. **`RevocationMap.apply` keeps the later expiry when it replaces an entry with a stricter one.** The SD code could shorten protection when out-of-order delivery puts a stricter entry with an earlier expiry first.

## Review Focus

1. Redis down at startup → the app still boots, applies the PG snapshot, and keeps polling PG every 2s until Redis returns. Owner: Task 3.
2. App shutdown while `XREAD BLOCK` is pending → `app.close()` returns promptly, with no unhandled rejection and no reconnect loop after close. Owner: Task 3.
3. A malformed stream entry (missing field, non-numeric version) is skipped with a warning, and the cursor still advances so the same entry is not reread forever. Owner: Task 3.
4. Out-of-order or duplicate entries → the strictest entry wins and the later expiry is kept. Owner: Task 1.
5. A token without org claims is checked only against `user` and `session`. A token with org claims is also checked against `membership` (`mid`/`mv`) and `org` (`ov`). Owner: Task 4.

---

### Task 1: `RevocationMap` in the SDK

**Files:**
- Create: `src/sdk/revocation-map.ts`
- Test: `src/sdk/revocation-map.spec.ts`

**Interfaces:**
- Produces, as in SD §1.2:
  - `RevocationKind`, declared locally with the same union as `shared/domain/revocation.ts` (the SDK must not import app code);
  - `RevocationEntry = { kind; subjectId; minVersion: number | null; expiresAtMs: number }`;
  - `RevocationClaims = { sub; sid; mid?; org?; uv; mv?; ov? }`;
  - `RevocationVerdict`;
  - `class RevocationMap { apply(entry): void; check(claims, nowMs): RevocationVerdict; prune(nowMs): number; get size(): number }`.
- Change from the SD (Decision 6): when `apply` replaces the current entry with a stricter one, store `expiresAtMs: Math.max(entry.expiresAtMs, current.expiresAtMs)`.

- [ ] **Step 1: Write the failing tests.** Copy the three SD Appendix B tests, then add:
  - `it('keeps the later expiry when a stricter entry arrives first-expiring')`: apply `{user u1 min 4 exp 10_000}`, then `{user u1 min 5 exp 5_000}` → `check({uv:4}, 7_000)` is `stale_user`;
  - `it('is idempotent for duplicates')`: applying the same entry twice keeps `size === 1` and the same verdicts;
  - `it('checks membership and org only for org-scoped tokens')`: a membership entry for `m1` does not affect claims without `mid`.
- [ ] **Step 2:** `pnpm -s vitest run --project unit src/sdk`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same command. Expected: PASS.
- [ ] **Step 5: Checkpoint.**

### Task 2: Fan-out carries `issuedAtMs`

**Files:**
- Modify: `src/modules/revocation/infrastructure/revocation-fanout.consumer.ts`
- Test: `test/integration/revocation-fanout.int-spec.ts`

**Interfaces:**
- Produces:
  - the stream entry gains the field `issuedAtMs`, which is `Date.parse(event.occurredAt)`; the schema also parses `occurredAt: z.iso.datetime()`;
  - the published JSON gains `issuedAtMs`;
  - field order: `kind subjectId minVersion expiresAtMs issuedAtMs reason`.

- [ ] **Step 1:** Update the expectations in the first fan-out test: the fields include `issuedAtMs: String(NOW.getTime())`, and the JSON includes `issuedAtMs: NOW.getTime()`.
- [ ] **Step 2:** `pnpm -s test:int revocation-fanout`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same command. Expected: PASS (3).
- [ ] **Step 5: Checkpoint.**

### Task 3: `RevocationFeed` + `RevocationFeedModule`

**Files:**
- Create: `src/modules/revocation/infrastructure/revocation-feed.ts`
- Create: `src/modules/revocation/revocation-feed.module.ts`
- Modify: `src/modules/revocation/revocation-api.module.ts` (import the feed module for `REVOCATION_SNAPSHOT_READER` instead of providing it)
- Test: `test/integration/revocation-feed.int-spec.ts`

**Interfaces:**
- Consumes: `RevocationMap` (Task 1); `RevocationSnapshotReader.live(now)` (6a); `REVOCATION_STREAM` (6a); the `REDIS` client; `CLOCK`.
- Produces:
  - `export const REVOCATION_POLL = { blockMs: seconds(1), fallbackPollMs: seconds(2), pruneEveryMs: seconds(10), batch: 500 } as const`, in the same file.
  - `class RevocationFeed implements OnApplicationBootstrap, OnApplicationShutdown`, with constructor `(map: RevocationMap, redis: Redis, reader: RevocationSnapshotReader, clock: Clock, stream: string)`:
    - **`onApplicationBootstrap(): Promise<void>`** awaits the first `resync()`, so the map holds the PG snapshot before the app serves, then starts the loop without awaiting it.
    - **`resync()` (private):**
      1. `lastId` = id of `XREVRANGE stream + - COUNT 1`, or `'0-0'` when the stream is empty, or `undefined` when Redis fails;
      2. apply `reader.live(now)`, converting each `expiresAt` to ms.
    - **The loop (private):**
      - with a cursor: `XREAD COUNT batch BLOCK blockMs STREAMS stream cursor` on `this.reader$ = redis.duplicate()` (its own connection, created in bootstrap);
      - per entry: parse the fields, `map.apply`, set `lastLagMs = clock.now() - issuedAtMs` and `logger.debug({ lagMs })`, advance the cursor;
      - a malformed entry → `logger.warn` and the cursor still advances;
      - on any Redis error → `logger.warn` (at most once per outage), wait `fallbackPollMs`, then `resync()`;
      - with no cursor → wait `fallbackPollMs` and `resync()`;
      - `map.prune(now)` at most every `pruneEveryMs`.
    - **`onApplicationShutdown()`** sets `stopped` and calls `this.reader$.disconnect()`. The loop exits on the next turn, and errors after stop are swallowed.
    - **Getters:** `lastLagMs: number | undefined`; `lastSyncAtMs: number | undefined` (the last successful XREAD or resync; Phase 7 uses it for staleness).
  - `RevocationFeedModule`:
    - provides `{ provide: RevocationMap, useValue: new RevocationMap() }`;
    - provides `provideClass(TypeOrmRevocationSnapshotReader, [DataSource], REVOCATION_SNAPSHOT_READER)`;
    - provides `provideClass(RevocationFeed, [RevocationMap, REDIS, REVOCATION_SNAPSHOT_READER, CLOCK, fixed(REVOCATION_STREAM)])`;
    - exports `RevocationMap` and `REVOCATION_SNAPSHOT_READER`.

- [ ] **Step 1: Write the failing integration tests.** Use `createPersistenceApp` with `ClockModule`, `RedisModule` and `RevocationFeedModule`. Override the stream with a unique name: construct `RevocationFeed` directly with a fresh `RevocationMap` and drive its lifecycle hooks. Tests:
  - `it('starts from the PG snapshot')`: insert a live `membership` row → after `onApplicationBootstrap()`, `map.check({ ... mid, mv: 1 })` is `stale_membership` (row `min_version 2`).
  - `it('applies a new stream entry within 1s')`: after bootstrap, `XADD` a `session` entry with `minVersion ''`. Poll `check` every 50ms; it becomes `stale_session` within 1000ms, and `lastLagMs` is a number.
  - `it('skips a malformed entry and keeps reading')`: `XADD` `{ kind: 'nope' }` then a valid entry → the valid entry is applied within 1s.
  - `it('falls back to the PG snapshot while Redis is unreachable')`: construct with an offline client (`createTestRedis('redis://127.0.0.1:1/0')`, wrapped as the `redis` argument). Bootstrap resolves, the snapshot row applies, a row inserted afterwards applies within 3s, and bootstrap does not throw.
  - `it('stops promptly on shutdown')`: `onApplicationShutdown()` resolves in under 1500ms while an `XREAD BLOCK` is pending.
- [ ] **Step 2:** `pnpm -s test:int revocation-feed`. Expected: FAIL.
- [ ] **Step 3:** Implement the feed and the module. Update `RevocationApiModule` to import `RevocationFeedModule`.
- [ ] **Step 4:** Same command. Expected: PASS (5). Also `pnpm -s test:e2e revocations` should still pass.
- [ ] **Step 5: Checkpoint.**

### Task 4: `AccessTokenGuard` enforces the map

**Files:**
- Create: `src/modules/session/presentation/revocation-claims.ts` (+ `revocation-claims.spec.ts`)
- Modify: `src/modules/session/presentation/access-token.guard.ts`, `src/modules/session/session-guard.module.ts` (import `RevocationFeedModule`)
- Test: `test/e2e/revocation-enforcement.e2e-spec.ts`

**Interfaces:**
- Consumes: `RevocationMap` (Task 1, provided by `RevocationFeedModule`); session `AccessClaims`; `CLOCK`.
- Produces:
  - **`revocationClaimsOf(claims: AccessClaims): RevocationClaims`** maps `sub`, `sid`, `uv`, plus, when `claims.org` is set, `mid = org.membershipId`, `org = org.orgId`, `mv`, `ov`.
  - **The guard:** after `verify` it runs `map.check(revocationClaimsOf(claims), clock.now().getTime())`. On `!ok` it sets `WWW-Authenticate: Bearer error="invalid_token", error_description="token_stale"` and throws `SessionInvalidError`. The guard constructor gains `RevocationMap` and `@Inject(CLOCK) clock`.

- [ ] **Step 1: Write the failing tests:**
  - `revocation-claims.spec.ts`:
    - `it('maps a user-only token without org fields')`;
    - `it('maps org claims to mid/org/mv/ov')`.
  - `revocation-enforcement.e2e-spec.ts`: api role plus `IdentityHttpModule`, `SessionHttpModule`, `IdentityWorkerModule`, `OrganizationWorkerModule`, `RevocationWorkerModule`, with the e2e helpers copied from `organization-members.e2e-spec.ts` (register/verify, login, create org, invite + accept). Tests:
    - `it('rejects a suspended member's old token within 1s, then refresh drops the org')`:
      - the owner suspends the member; `const t0 = Date.now()`; `await relay()`;
      - poll `GET /iam/me/sessions` with the member's old token every 50ms until 401; `Date.now() - t0 < 1000`; the header contains `token_stale`;
      - refresh with the member's refresh token → 200, and the new token has no `org`;
      - `GET /iam/orgs/:orgId/members` with the new token → 403;
      - `POST /auth/session/organization { orgId }` → 403 `ORG.NOT_MEMBER`.
    - `it('rejects a remotely revoked device's access token within 1s')`: log in twice (devices A and B); with A, `DELETE /iam/me/sessions/:sidOfB`; `relay()` → B's access token gets 401 within 1s, while A's token still answers 200.
    - `it('keeps accepting tokens nobody revoked')`: a third user's token answers 200 throughout.
- [ ] **Step 2:** `pnpm -s vitest run --project unit src/modules/session/presentation` and `pnpm -s test:e2e revocation-enforcement`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same commands, plus the full `pnpm -s test:e2e` (every guarded route now needs the feed module). Expected: PASS.
- [ ] **Step 5: Checkpoint.**

### Task 5: Cleanup job (worker)

**Files:**
- `pnpm add @nestjs/schedule@12.0.4`
- Create: `src/modules/revocation/infrastructure/revocation-cleanup.job.ts`
- Modify: `src/modules/revocation/revocation-worker.module.ts` (provide the job), `src/app.module.ts` (`ScheduleModule.forRoot()` in the `worker` role only)
- Test: `test/integration/revocation-cleanup.int-spec.ts`

**Interfaces:**
- Produces:
  - `class RevocationCleanupJob`, constructor `(dataSource: DataSource, logger?)`;
  - `@Interval('revocation-cleanup', minutes(5)) async run(): Promise<number>` deletes up to `CLEANUP_BATCH = 10_000` rows with `DELETE FROM revocation_events WHERE seq IN (SELECT seq FROM revocation_events WHERE expires_at <= now() ORDER BY seq LIMIT $1)` and returns the count;
  - each run loops until fewer than `CLEANUP_BATCH` rows are deleted;
  - it is idempotent, with no lock (Decision 1);
  - it runs a single statement per batch, outside `uow.run()` (no aggregate, no events). Ledger this as a ruling: the "every write in uow.run()" rule exists for aggregate and outbox atomicity, and a lone idempotent DELETE has neither.

- [ ] **Step 1: Write the failing tests:**
  - `it('deletes expired rows only')`: insert 2 expired rows and 1 live row (unique subjects) → `run()` ≥ 2, and the live row remains;
  - `it('is safe to run twice at once')`: `Promise.all([run(), run()])` resolves, and the expired rows are gone.
- [ ] **Step 2:** `pnpm -s test:int revocation-cleanup`. Expected: FAIL.
- [ ] **Step 3:** Install, implement, wire.
- [ ] **Step 4:** Same command. Expected: PASS. The worker role boots (`node` boot script against `dist`, as in 6a).
- [ ] **Step 5: Checkpoint.**

### Task 6: Delivery survives a dead worker (roadmap "Done when" #3)

**Files:**
- Test: `test/integration/revocation-relay-failover.int-spec.ts`

**Interfaces:**
- Consumes: `RevocationCoreModule`, `RevocationWorkerModule` (6a), `createPersistenceApp`.

- [ ] **Step 1: Write the test:**
  - `it('another relay delivers within 1s when the issuing process dies after commit')`:
    - app A: relay disabled, `RevocationCoreModule`;
    - app B: `OUTBOX_RELAY_ENABLED: true`, `RedisModule`, `RevocationWorkerModule`;
    - `DELETE FROM nest_outbox.messages` first;
    - A issues a revocation inside `uow.run`, then `await A.close()` (the "crash" before its relay runs);
    - within 1000ms, `XRANGE revocations` contains an entry whose `subjectId` matches.
- [ ] **Step 2:** `pnpm -s test:int revocation-relay-failover`. If it passes at once, that is acceptable, because the behaviour comes from 6a plus the 250ms poll. Ledger it as "verification test, passed first run".
- [ ] **Step 3: Checkpoint.**

### Task 7: Docs and the full gate

**Files:**
- Roadmap Phase 6:
  - tick the RevocationMap, cron and metric items, annotated "(log-based; exporter in P11)" and "(no lock: idempotent; @nestjs/locks deferred to P10)";
  - tick the three "Done when" lines;
  - add a "6b done" note.
- `.claude/rules/architecture.md`: one line saying `AccessTokenGuard` checks `RevocationMap` (fed by `RevocationFeed`); a stale token gets 401 `token_stale`.
- `CLAUDE.md`: no change expected.

- [ ] **Step 1:** Update the docs.
- [ ] **Step 2: Gate.** Run, in order:
  1. `npx prettier --check "src/**/*.ts" "test/**/*.ts"`
  2. `pnpm -s lint`
  3. `npx tsc --noEmit --incremental false`
  4. `rm -rf dist`
  5. `pnpm -s test`
  6. `pnpm -s test:int`
  7. `pnpm -s test:e2e` (twice)
  8. `pnpm -s build`
  9. `pnpm -s openapi:export`
  10. the worker boot check

  Expected: all green.
- [ ] **Step 3: Checkpoint.** Report to the user.
