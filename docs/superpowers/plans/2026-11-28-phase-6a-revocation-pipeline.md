# Phase 6a — Revocation pipeline (issue, fan out, snapshot) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (chosen for this project: inline, one session) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every authorization change writes a version-based revocation in the same transaction, the worker fans it out to Redis (`XADD` + `PUBLISH`), and agents can load the live set from `GET /internal/revocations`.

**Architecture:**
- **Shared port.** `REVOCATION_ISSUER` / `RevocationIssuer` sits in the shared kernel, like `UNIT_OF_WORK` and `CLOCK`, so identity, session and organization use cases call it without depending on each other.
- **Issuing.** `issue()` must run inside `uow.run()`:
  - it inserts a row into `revocation_events` (the table already exists, from migration 0001);
  - it tracks a one-event `EventSource`, so the UoW writes `revocation.issued` to the outbox in the same transaction. A rolled-back use case therefore leaves no revocation behind.
- **Fan-out.** The worker consumer `revocation-fanout` turns each `revocation.issued` into `XADD revocations MAXLEN ~ 100000` + `PUBLISH revocations`.
- **Snapshot.** The `api` role serves `GET /internal/revocations?snapshot=1` from Postgres (live rows only), behind a shared internal token.
- **Not in 6a.** The guard-side `RevocationMap`, the Redis subscription, the cleanup cron and `revocation_lag_ms` are Phase 6b.

**Tech Stack:**
- NestJS 12 (ESM), TypeORM raw SQL through `TransactionContext`, `@nestjs/outbox`.
- ioredis (existing global `REDIS` client), Zod 4, Vitest.

**Spec:**
- `../CORNAL_AUTH_SYSTEM_DESIGN.md`: §1.2 (`RevocationMap`, kinds, `minVersion`), §4.2 (sequence, time budget, trigger table), §2.2 (`revocation_events` DDL).
- Roadmap: `docs/superpowers/plans/2026-11-26-cornal-auth-roadmap.md`, Phase 6.

## Global Constraints

- Pure ESM, relative imports end in `.js`. Imports reached via `../../` or further use `#src/...`. No barrel `index.ts`, no `any`, no `!`. `as` only at trusted boundaries.
- `domain/` and `application/` never import `@nestjs/*` or `typeorm`. Ports use Symbol tokens whose names differ from their types.
- Every DB write happens inside `uow.run()`.
- Raw secrets never enter the outbox (a revocation carries only ids and versions).
- Revocation entry TTL = access TTL + 60s skew (**11 min** with the 600s access TTL).
- Version-based, never timestamp-based. `min_version NULL` = revoked outright.
- Kinds are exactly `user | session | membership | org` (DB `CHECK` constraint).
- Wire providers with `provideClass(Cls, [TOKEN, from(APP_CONFIG, c => c.X), fixed(v)], PORT?)`.
- Durations are milliseconds built from `shared/domain/duration.ts`.
- Every new outbox topic is registered in `OutboxTopics` (module `onModuleInit`), in every role.
- Do not commit or push: the user commits. "Checkpoint" steps only run the gate.

## Decisions taken in this plan (ledger them as rulings if you deviate)

1. **Explicit port, not event listeners.** Use cases call `revocations.issue(...)`, as the roadmap says.
2. **Lockout does not revoke.** An attacker's five wrong passwords must not sign the real user out; the SD table revokes only on an admin lock, which does not exist yet.
3. **Suspend uses only the `membership` revocation.** SD §4.2 also mentions revoking sessions whose active org is the suspended org. That is skipped: the `mv` bump already kills the token, and refresh then drops the org.
4. **"Sign out other devices" stays per-session.** It keeps the caller's session, so it cannot bump `user`.
5. **The internal endpoint needs `x-internal-token` = `INTERNAL_API_TOKEN`,** compared in constant time. This is defense in depth on top of network isolation. If the variable is unset, every request gets 403 (fail closed).

## Review Focus

1. A use case that calls `issue()` and then returns `err()` rolls back → no `revocation_events` row and no outbox message. Owner: Task 2.
2. Revoking something already revoked or unchanged → no new revocation:
   - logout of an already-revoked session;
   - a member update with the same roles and status;
   - a role update that does not change its permissions.

   Owners: Tasks 4, 5.
3. `minVersion: null` survives the Redis round trip as "outright": the stream field is the empty string, the published JSON has `null`. Owner: Task 6.
4. Expired rows never appear in the snapshot, and a missing or wrong internal token returns 403, including when `INTERNAL_API_TOKEN` is unset. Owner: Task 7.
5. A malformed `revocation.issued` payload throws in the consumer, so the outbox retries and then dead-letters it; nothing is half-written to Redis. Owner: Task 6.

---

### Task 1: Revocation types, shared port, and the `revocation.issued` event

**Files:**
- Create: `src/shared/domain/revocation.ts`
- Modify: `src/shared/application/ports.ts` (append the port)
- Create: `src/shared/application/revocation.test-support.ts`
- Create: `src/modules/revocation/domain/revocation-policy.ts`
- Create: `src/modules/revocation/domain/revocation-issued.ts`
- Test: `src/modules/revocation/domain/revocation-issued.spec.ts`

**Interfaces:**
- Produces:
  - `src/shared/domain/revocation.ts`:
    - `type RevocationKind = 'user' | 'session' | 'membership' | 'org'`;
    - `type RevocationRequest = { readonly kind: RevocationKind; readonly subjectId: string; readonly minVersion: number | null; readonly reason: string }`.
  - `ports.ts`:
    - `export const REVOCATION_ISSUER = Symbol('REVOCATION_ISSUER')`;
    - `export interface RevocationIssuer { issue(request: RevocationRequest): Promise<void> }`, documented as "inside `uow.run()` only".
  - `revocation.test-support.ts`: `class RecordingRevocationIssuer implements RevocationIssuer { readonly issued: RevocationRequest[] }`. `issue` pushes onto `issued`.
  - `revocation-policy.ts`: `REVOCATION_POLICY = { expiryLeewayMs: minutes(1) } as const`.
  - `revocation-issued.ts`:
    - `export const REVOCATION_ISSUED = 'revocation.issued'`;
    - `type RevocationIssuedPayload = { kind; subjectId; minVersion: number | null; reason; expiresAt: string /* ISO */ }`;
    - `revocationIssued(request: RevocationRequest, now: Date, accessTtlMs: number): DomainEvent<typeof REVOCATION_ISSUED, RevocationIssuedPayload>`.
    - `aggregateType: 'Revocation'`, `aggregateId: \`${kind}:${subjectId}\``. The outbox key orders messages per subject.
    - `expiresAt = now + accessTtlMs + REVOCATION_POLICY.expiryLeewayMs`.

- [ ] **Step 1: Write the failing test** `revocation-issued.spec.ts`:
  - `it('expires one access TTL plus a minute after issue')`: with `now = 2026-01-01T00:00:00Z` and `accessTtlMs = minutes(10)`, `payload.expiresAt === '2026-01-01T00:11:00.000Z'`.
  - `it('keys the event by kind and subject')`: `aggregateId === 'membership:<uuid>'`, `type === 'revocation.issued'`.
  - `it('keeps null as an outright revocation')`: `payload.minVersion === null` for `{ kind: 'session', minVersion: null }`.
- [ ] **Step 2:** `pnpm -s vitest run --project unit src/modules/revocation`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement the files listed under Interfaces.
- [ ] **Step 4:** Same command. Expected: PASS (3 tests). Then run `npx tsc --noEmit --incremental false`; it should be clean.
- [ ] **Step 5: Checkpoint.**

### Task 2: `TypeOrmRevocationIssuer` + `RevocationCoreModule`

**Files:**
- Create: `src/modules/revocation/infrastructure/typeorm-revocation-issuer.ts`
- Create: `src/modules/revocation/revocation-core.module.ts`
- Test: `test/integration/revocation-issuer.int-spec.ts`

**Interfaces:**
- Consumes: Task 1 (`RevocationRequest`, `revocationIssued`, `REVOCATION_ISSUED`); `TransactionContext.requireManager()` / `.track()`; `CLOCK`.
- Produces:
  - `class TypeOrmRevocationIssuer implements RevocationIssuer`, constructor `(tx: TransactionContext, clock: Clock, accessTtlMs: number)`.
  - `issue()`:
    - `INSERT INTO revocation_events (kind, subject_id, min_version, reason, expires_at) VALUES ($1..$5)` through `tx.requireManager()`. Outside a UoW this throws `InvariantViolation`, which is intended.
    - Then `tx.track({ pullEvents: once(event) })`, where `once` returns `[event]` the first time and `[]` after.
    - `expires_at` is the event's `expiresAt`, so the row and the message agree.
  - `RevocationCoreModule`:
    - provides `provideClass(TypeOrmRevocationIssuer, [TransactionContext, CLOCK, from<AppConfig>(APP_CONFIG, c => seconds(c.ACCESS_TOKEN_TTL_SECONDS))], REVOCATION_ISSUER)`;
    - exports `REVOCATION_ISSUER`;
    - `onModuleInit` registers `REVOCATION_ISSUED` in `OutboxTopics`.

- [ ] **Step 1: Write the failing integration test**, using `createPersistenceApp` as `unit-of-work.int-spec.ts` does, and register the topic:
  - `it('writes the row and the outbox message in one transaction')`: `uow.run(async () => { await issuer.issue({ kind: 'user', subjectId, minVersion: 3, reason: 'password_change' }); return ok(undefined); })`.
    - Exactly one `revocation_events` row exists for `subject_id`, with `min_version = 3`, and `expires_at - created_at` within 11 min ± 5s.
    - Exactly one `nest_outbox.messages` row exists with topic `revocation.issued` and key `user:<subjectId>`.
  - `it('leaves nothing behind when the use case returns err()')`: issue, then return `err(...)` → zero rows in both tables for that subject.
  - `it('refuses to write outside a unit of work')`: `issuer.issue(...)` rejects with `InvariantViolation`.
- [ ] **Step 2:** `pnpm -s test:int revocation-issuer`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement the issuer and the module.
- [ ] **Step 4:** Same command. Expected: PASS (3 tests).
- [ ] **Step 5: Checkpoint.**

### Task 3: Identity triggers: password reset and change → `user`

**Files:**
- Modify: `src/modules/identity/application/reset-password.use-case.ts`, `change-password.use-case.ts`
- Modify: `src/modules/identity/identity-core.module.ts` (import `RevocationCoreModule`, add `REVOCATION_ISSUER` to both `provideClass` dep lists)
- Test: the two existing `*.use-case.spec.ts` files

**Interfaces:**
- Consumes: `RevocationIssuer` (Task 1), `RecordingRevocationIssuer`.
- Produces: both use cases take `revocations: RevocationIssuer` as their **last** constructor parameter. Inside `uow.run`, right after `user.resetPassword` / `user.changePassword`, they call `issue({ kind: 'user', subjectId: user.id, minVersion: user.tokenVersion, reason: 'password_reset' | 'password_change' })`.

- [ ] **Step 1: Write the failing tests** (one per spec, using the existing setup plus a `RecordingRevocationIssuer`):
  - `it('revokes every token issued before the reset')`: `issued` equals `[{ kind: 'user', subjectId: user.id, minVersion: <tokenVersion after reset>, reason: 'password_reset' }]`.
  - `it('revokes every token issued before the change')`: the same with `'password_change'`.
  - In each spec, add an assertion to the existing weak/breached-password failure test: `issued` stays `[]`.
- [ ] **Step 2:** `pnpm -s vitest run --project unit src/modules/identity/application`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement, and wire `identity-core.module.ts` (the `provideClass` tuple type makes a missing dependency a compile error).
- [ ] **Step 4:** Same command plus `npx tsc --noEmit --incremental false`. Expected: PASS, tsc clean.
- [ ] **Step 5: Checkpoint.**

### Task 4: Session triggers: logout, remote revoke, revoke others, refresh → `session`

**Files:**
- Modify: `src/modules/session/domain/session.ts`: `revoke(reason, now): boolean`, true only when it changed state.
- Create: `src/modules/session/application/revoke-and-save.ts`
- Modify: `logout.use-case.ts`, `revoke-session.use-case.ts`, `revoke-all-sessions.use-case.ts`, `refresh-session.use-case.ts`, `session-core.module.ts`
- Test: `session.spec.ts` (domain), `logout.use-case.spec.ts`, `refresh-session.use-case.spec.ts`; create `revoke-session.use-case.spec.ts` and `revoke-all-sessions.use-case.spec.ts` if they do not exist (use `session.test-support.ts` fakes).

**Interfaces:**
- Consumes: `RevocationIssuer`, `RecordingRevocationIssuer`, `SessionRepository`.
- Produces:
  - `revokeAndSave(session: Session, reason: RevokeReason, now: Date, deps: { sessions: SessionRepository; revocations: RevocationIssuer }): Promise<void>`. If `session.revoke(...)` returned true, it issues `{ kind: 'session', subjectId: session.id, minVersion: null, reason }`. It always saves.
  - Logout, revoke-session and revoke-all use it. Each takes `revocations: RevocationIssuer` as its **last** constructor parameter.
  - Refresh, last constructor parameter `revocations`:
    - the `user_inactive` path uses `revokeAndSave`;
    - the reuse path records `wasRevoked = session.snapshot.revokedAt !== null` before `session.rotate(...)`. If the rotation fails and the session is now revoked when it was not before, it issues `{ kind: 'session', subjectId: session.id, minVersion: null, reason: 'reuse_detected' }` before `saveIfChanged`.

- [ ] **Step 1: Write the failing tests:**
  - `session.spec.ts`: `it('revoke reports whether it changed anything')`: the first call returns `true`, the second `false`, and only one `session.revoked` event is raised.
  - `logout.use-case.spec.ts`:
    - `it('issues an outright session revocation')`: `issued` equals `[{ kind: 'session', subjectId: sid, minVersion: null, reason: 'logout' }]`;
    - `it('does not re-issue for an already revoked session')`: logging out twice leaves `issued.length === 1`.
  - `revoke-all-sessions`: `it('issues one revocation per revoked session, skipping the kept one')`: with 3 active sessions and `exceptSessionId` set to one of them, `issued` lists exactly the other two ids.
  - `refresh-session.use-case.spec.ts`:
    - `it('issues a session revocation when reuse is detected')`;
    - `it('issues a session revocation when the user may no longer authenticate')`;
    - `it('issues nothing on a normal rotation or a grace-window conflict')`.
- [ ] **Step 2:** `pnpm -s vitest run --project unit src/modules/session`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement and wire `session-core.module.ts` (import `RevocationCoreModule`).
- [ ] **Step 4:** Same command plus tsc. Expected: PASS.
- [ ] **Step 5: Checkpoint.**

### Task 5: Organization triggers: member change, member removal, role permissions → `membership` / `org`

**Files:**
- Modify: `src/modules/organization/application/update-member.use-case.ts`, `remove-member.use-case.ts`, `update-role.use-case.ts`, `organization-core.module.ts`
- Test: their `*.use-case.spec.ts` files (create any that are missing, using `organization.test-support.ts`)

**Interfaces:**
- Consumes: `RevocationIssuer`, `RecordingRevocationIssuer`; `Membership.authzVersion`; `Organization.snapshot.authzEpoch`.
- Produces (each use case takes `revocations: RevocationIssuer` as its **last** constructor parameter):
  - **update-member:** when `applyChange(...)` returns true, issue `{ kind: 'membership', subjectId: member.id, minVersion: member.authzVersion, reason: 'member_changed' }`.
  - **remove-member:** before `memberships.delete(member)`, issue `{ kind: 'membership', subjectId: member.id, minVersion: null, reason: 'member_removed' }`.
  - **update-role:** after `org.bumpAuthzEpoch()`, issue `{ kind: 'org', subjectId: org.id, minVersion: org.snapshot.authzEpoch, reason: 'role_permissions_changed' }`.

- [ ] **Step 1: Write the failing tests:**
  - **update-member:**
    - `it('revokes the member's tokens when roles change')`: `minVersion` equals the new `authzVersion`;
    - `it('revokes on suspend')`;
    - `it('issues nothing when the change is a no-op')`, with the same roles and same status;
    - `it('issues nothing when the change is rejected')`, e.g. the last owner.
  - **remove-member:**
    - `it('revokes the removed membership outright')`;
    - `it('issues nothing when the last owner cannot be removed')`.
  - **update-role:**
    - `it('revokes the whole org when permissions change')`;
    - `it('issues nothing on a rename only')`.
- [ ] **Step 2:** `pnpm -s vitest run --project unit src/modules/organization`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement and wire `organization-core.module.ts` (import `RevocationCoreModule`).
- [ ] **Step 4:** Same command plus tsc. Expected: PASS.
- [ ] **Step 5: Checkpoint.**

### Task 6: Worker consumer `revocation-fanout` → Redis stream + pub/sub

**Files:**
- Create: `src/modules/revocation/infrastructure/revocation-fanout.consumer.ts`
- Create: `src/modules/revocation/revocation-worker.module.ts`
- Modify: `src/app.module.ts` (add `RevocationWorkerModule` to the `worker` role)
- Test: `test/integration/revocation-fanout.int-spec.ts`

**Interfaces:**
- Consumes: the `REDIS` client (ioredis); `REVOCATION_ISSUED` and the payload shape from Task 1.
- Produces:
  - `export const REVOCATION_STREAM = 'revocations'` (also the pub/sub channel) and `export const REVOCATION_STREAM_MAXLEN = 100_000`.
  - `class RevocationFanoutConsumer`, constructor `(redis: Redis, stream: string)`, wired with `fixed(REVOCATION_STREAM)`. Its method is `@OnOutboxMessage(REVOCATION_ISSUED, { consumer: 'revocation-fanout' }) fanOut(payload: unknown): Promise<void>`.
  - `fanOut()`:
    - parses the payload with a Zod schema of the `DomainEvent` envelope plus `RevocationIssuedPayload`, and throws on a mismatch;
    - runs one `multi()` with `xadd(stream, 'MAXLEN', '~', MAXLEN, '*', 'kind', k, 'subjectId', s, 'minVersion', minVersion === null ? '' : String(minVersion), 'expiresAtMs', String(epochMs), 'reason', r)` and `publish(stream, JSON.stringify({ kind, subjectId, minVersion, expiresAtMs }))`;
    - throws if `exec()` reports an error.
  - There are no DB writes, so no `processInTransaction`. A redelivered message appends a duplicate entry, which is harmless because `RevocationMap.apply` is idempotent.

- [ ] **Step 1: Write the failing integration test** against real Redis (`testRedisUrl()`), with a unique stream name per test (`revocations-test-<uuid>`):
  - `it('appends to the stream and publishes the same entry')`: subscribe a second ioredis client to the channel, call `fanOut(event)`. Then:
    - `XRANGE` returns one entry with fields `kind`, `subjectId`, `minVersion: '7'`, `expiresAtMs`, `reason`;
    - the subscriber receives JSON with `minVersion: 7`.
  - `it('encodes an outright revocation as an empty minVersion and JSON null')`.
  - `it('rejects a malformed payload without touching Redis')`: `fanOut({ type: 'revocation.issued', payload: { kind: 'nope' } })` rejects, and `XLEN` stays 0.
- [ ] **Step 2:** `pnpm -s test:int revocation-fanout`. Expected: FAIL.
- [ ] **Step 3:** Implement the consumer, the worker module (imports `RevocationCoreModule`, provides the consumer) and the role wiring.
- [ ] **Step 4:** Same command. Expected: PASS (3 tests).
- [ ] **Step 5: Checkpoint.**

### Task 7: `GET /internal/revocations?snapshot=1` (api role)

**Files:**
- Create: `src/contracts/revocation.schemas.ts`
- Create: `src/modules/revocation/application/ports.ts`, `get-revocation-snapshot.use-case.ts`
- Create: `src/modules/revocation/infrastructure/typeorm-revocation-snapshot.reader.ts`
- Create: `src/modules/revocation/presentation/internal-token.guard.ts`, `internal-revocations.controller.ts`
- Create: `src/modules/revocation/revocation-api.module.ts`
- Modify:
  - `src/app.module.ts`: add the module to the `api` role;
  - `src/config/env.schema.ts` (+ spec) and `.env.example`;
  - `src/openapi/app-openapi.ts`: guard map + security scheme.
- Test: `test/e2e/revocations.e2e-spec.ts`; `env.schema.spec.ts`

**Interfaces:**
- Consumes: `revocation_events`; the `CLOCK` port; `ApiResult` from `shared/infrastructure/http/openapi/api-docs.ts`.
- Produces:
  - **Contract:** `RevocationSnapshotResponseSchema = z.strictObject({ generatedAt: z.string(), entries: z.array(z.strictObject({ kind: z.enum(['user','session','membership','org']), subjectId: z.string(), minVersion: z.number().int().nullable(), expiresAt: z.string() })) })`.
  - **Port:**
    - `REVOCATION_SNAPSHOT_READER`;
    - `interface RevocationSnapshotReader { live(now: Date): Promise<RevocationEntryView[]> }`.

    It runs `SELECT kind, subject_id, min_version, expires_at FROM revocation_events WHERE expires_at > $1 ORDER BY seq` on the default manager.
  - **Use case:** `GetRevocationSnapshotUseCase.execute(): Promise<RevocationSnapshotResponse>`.
  - **Env:** `INTERNAL_API_TOKEN: z.string().min(32).optional()`.
  - **`InternalTokenGuard`** (`CanActivate`):
    - compares the sha256 of the `x-internal-token` header with the sha256 of the configured token using `timingSafeEqual`;
    - throws Nest `ForbiddenException` (the filter maps it to 403 `COMMON.FORBIDDEN`) when the header is missing, the token differs, or no token is configured. Do not import another module's domain error.
  - **Controller:**
    - `@Controller('internal/revocations')` with `@UseGuards(InternalTokenGuard)`;
    - `@Get()` reads `@Query('snapshot', { schema: z.literal('1') })`, so any other value is a 422;
    - `@ApiResult(RevocationSnapshotResponseSchema)`.
  - **OpenAPI:**
    - add the scheme `internalToken: { type: 'apiKey', in: 'header', name: 'x-internal-token' }`;
    - add `INTERNAL_TOKEN_SCHEME = 'internalToken'` to `api-docs.ts`;
    - add to the guard map: `InternalTokenGuard → { security: { internalToken: [] }, errors: [CommonErrorCode.Forbidden] }`.

- [ ] **Step 1: Write the failing tests:**
  - `env.schema.spec.ts`: `it('INTERNAL_API_TOKEN must be at least 32 characters')`: a 31-character value is rejected and a 32-character value is accepted.
  - `revocations.e2e-spec.ts`: api role, `INTERNAL_API_TOKEN = 'x'.repeat(32)`. Insert one live and one expired row with `DataSource.query`, using unique subject ids. Then:
    - `it('returns only live entries')`: the response is 200, the live subject appears with `minVersion` as a number or null, the expired subject is absent, and `generatedAt` is an ISO string;
    - `it('rejects a missing or wrong token with 403')`;
    - `it('rejects every request when no token is configured')`: a second app with `INTERNAL_API_TOKEN` unset returns 403 even when it gets a header;
    - `it('requires snapshot=1')`: without the query parameter it returns 422.
  - The existing `openapi.e2e-spec.ts` must still pass: 403 is not 401, so the security rule holds.
- [ ] **Step 2:** `pnpm -s vitest run --project unit src/config` and `pnpm -s test:e2e revocations`. Expected: FAIL.
- [ ] **Step 3:** Implement the files listed under Interfaces.
- [ ] **Step 4:** Same commands plus `pnpm -s test:e2e openapi`. Expected: PASS.
- [ ] **Step 5: Checkpoint.**

### Task 8: Docs and the full gate

**Files:**
- Modify: `docs/superpowers/plans/2026-11-26-cornal-auth-roadmap.md`:
  - tick the Phase 6 items done in 6a;
  - add the note "6a done — plan `2026-11-28-phase-6a-revocation-pipeline.md`; RevocationMap in guard, cleanup cron, lag metric → 6b".
- Modify: `.claude/rules/architecture.md`, adding one line under Persistence: "Authorization changes call `REVOCATION_ISSUER.issue()` inside `uow.run()` (kind + new version, `null` = outright); never revoke on lockout."
- Modify: `CLAUDE.md`, only if a command changed (none expected).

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

  Expected: everything green; the api document contains `/internal/revocations`.
- [ ] **Step 3: Checkpoint.** Report to the user; they review and commit.
