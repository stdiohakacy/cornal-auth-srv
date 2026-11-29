# Phase 10a — Audit Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every sensitive event in the requirements becomes exactly one `audit_logs` row, written asynchronously: outbox → NATS JetStream → batched `audit-writer`.

**Architecture:** The unit of work already writes registered domain events to the outbox. It now also writes an **audit copy** (`audit.<event type>`, key `null`, its own UUIDv7 id = the future `audit_logs.id`) for every event type a module registered as audited, with request metadata in headers. The outbox `route` sends `audit.*` to a hand-written `JetStreamTransport` (`js.publish` with `Nats-Msg-Id` = message id, so broker acks and dedupes); everything else stays `local`. Failed logins have no aggregate, so an `AuditRecorder` adds the audit message directly. In the worker, `AuditWriter` pulls from a durable JetStream consumer in batches (≤ 500 messages or ≤ 200 ms), inserts them with one multi-row `INSERT … ON CONFLICT DO NOTHING`, then acks.

**Tech Stack:** NestJS 12 ESM, `@nestjs/outbox` 0.1.4 (custom `OutboxTransport`), `@nats-io/transport-node` 3.4.0 + `@nats-io/jetstream` 3.4.0 (new, ≥ 14 days old), PostgreSQL 17 (`audit_logs` partitioned, migration 0001), Vitest.

**Spec:** `../CORNAL_AUTH_SYSTEM_DESIGN.md` §2.3 (audit_logs keys/indices), §3.2 (no audit interceptor: domain events + headers + `AuditRecorder`), §3.3 (`audit-writer` batching), §2.4 point 4; roadmap Phase 10 (first four bullets + first "Done when"). 10b (next plan) = partition job + `GET /iam/orgs/:orgId/audit`.

## Global Constraints

- New packages pinned exactly: `@nats-io/transport-node@3.4.0`, `@nats-io/jetstream@3.4.0` (3.5.0 is 13 days old: blocked by `minimumReleaseAge`). Never touch `minimumReleaseAgeExclude`.
- Batches: **≤ 500 rows or ≤ 200 ms**, one multi-row `INSERT … ON CONFLICT DO NOTHING` per batch. `audit_logs.id` = outbox message id ⇒ a redelivered message never makes a second row.
- Metadata comes from outbox headers: `x-request-id`, `x-actor-id`, `x-ip`, `x-user-agent` (UA truncated to 512 chars, control characters stripped).
- Audit messages have `key: null` (never block an aggregate's queue) and topic `audit.<event type>`.
- Nothing raw-secret or password-related enters audit metadata; failed-login rows for an unknown email store `emailHash` (sha256 of the normalized email), not the email.
- NATS connection is lazy (first publish / first fetch), so roles and tests that never touch audit do not need NATS at boot; the worker registers a `nats` readiness check.
- Layering rules of `.claude/rules/architecture.md` apply; the new `audit` module follows the module layout.

## Event map (what "every sensitive event" means here)

| Requirement | `action` (= event type) | outcome | `subject_user_id` / `org_id` from payload |
|---|---|---|---|
| Login success | `session.started` (payload gains `orgId`, `amr`) | success | `userId` / `orgId` |
| Login failure | `session.login_failed` (AuditRecorder; reasons `invalid_credentials`, `account_locked`, `mfa_invalid_code`, `federated`) | failure | `userId` if known / – |
| Password change | `identity.user.password_changed` | success | `aggregateId` (User) |
| Account locked | `identity.user.locked` | success | `aggregateId` |
| MFA on / off | `mfa.totp.enrolled`, `mfa.totp.disabled` | success | `userId` |
| Session revocation | `session.revoked` | success | `userId` |
| Reuse detected | `session.refresh_reuse_detected` | failure | `userId` |
| Membership | `organization.member_added` (exists), **new** `organization.member_roles_changed`, `organization.member_suspended`, `organization.member_reactivated`, `organization.member_removed` | success | `userId` / `orgId` |
| Roles | **new** `organization.role_created`, `organization.role_updated`, `organization.role_deleted` | success | – / `orgId` |
| Org settings | **new** `organization.settings_changed` (`mfaRequired`) | success | – / `orgId` |
| Account linking | `federation.identity.linked`, `federation.identity.unlinked` | success | `userId` |

Subject rule: `payload.userId` if a string, else `aggregateId` when `aggregateType === 'User'`, else null. Org rule: `payload.orgId` if a string, else null. `metadata` = the payload minus `userId`/`orgId`, plus `{ aggregateType, aggregateId }`.

## Review Focus

1. A batch containing one poison message (malformed JSON or an `ip` header that is not an IP) must not block the rest: invalid IP → stored as NULL; an unparseable message → `term()` + error log, the other rows still inserted (Task 4 int `poison message is terminated, the batch still lands`).
2. The DB insert fails for the whole batch (PG down) → nothing is acked, everything is redelivered, and the next successful run yields exactly one row each (Task 4 int `insert failure naks the batch; the retry writes once`).
3. NATS down while the relay publishes an audit message → the outbox retries it later (attempt counted), local messages of the same aggregate are not delayed because audit messages have no key (Task 1 int `audit copies have no key`; transport int `publish throws when NATS is unreachable`).
4. Credential stuffing: each failed login costs one outbox insert and nothing else in the request (no NATS call in the request path) (Task 2 unit asserts the recorder is the only side effect; recorder int asserts one `nest_outbox.messages` row).
5. Redelivery after the writer crashed between INSERT and ack → still exactly one row (`ON CONFLICT DO NOTHING`) (Task 4 int `running twice over the same messages keeps one row`).

---

### Task 1: Audit fan-out in the unit of work + JetStream transport

**Files:**
- Modify: `package.json` / `pnpm-lock.yaml` (`pnpm add @nats-io/transport-node@3.4.0 @nats-io/jetstream@3.4.0`)
- Create: `src/shared/infrastructure/persistence/audited-events.ts` (+ spec) — registry like `OutboxTopics`
- Create: `src/shared/infrastructure/audit/audit-message.ts` (+ spec) — `auditHeaders(meta)`, `AUDIT_TOPIC_PREFIX = 'audit.'`, `routeOf(message)`
- Create: `src/shared/infrastructure/nats/nats-client.ts`, `nats.module.ts` (global), `jetstream.transport.ts`
- Modify: `src/shared/infrastructure/persistence/typeorm-unit-of-work.ts`, `persistence.module.ts` (transports + route), `src/config/env.schema.ts` (`AUDIT_STREAM` default `AUDIT`)
- Test: `test/integration/unit-of-work.int-spec.ts` (extend), `test/integration/jetstream-transport.int-spec.ts`

**Interfaces:**
- Produces:
  - `class AuditedEvents { register(...types: readonly string[]): void; isAudited(type: string): boolean }` — provided/exported by `PersistenceModule` next to `OutboxTopics`.
  - UoW `flushEvents`: for each pulled event, local message if `topics.isPublished(type)` (unchanged, id = event.id); **plus** if `audited.isAudited(type)`: `{ id: randomUUIDv7(), topic: 'audit.' + type, key: null, payload: event, headers: auditHeaders(meta) }`. Both in the same `outbox.add` call. Local message headers also carry `x-ip`/`x-user-agent` (same helper).
  - `auditHeaders(meta: RequestMeta | undefined): Record<string, string>` — keys `x-request-id`, `x-actor-id`, `x-ip`, `x-user-agent`; absent values omitted; UA: strip `[\u0000-\u001f\u007f]`, max 512.
  - `routeOf(message: { topic: string }): 'nats' | 'local'`.
  - `class NatsClient { constructor(url: string, streamName: string); jetstream(): Promise<JetStreamClient>; ensureStream(): Promise<void>; close(): Promise<void> }` — lazy memoized connect; stream `{ name, subjects: ['audit.>'], storage: file, max_age: 7 days, duplicate_window: 2 min }` created if missing.
  - `class JetStreamTransport extends OutboxTransport { publish(message, { signal }) }` — `js.publish(message.topic, JSON.stringify(envelope), { msgID: message.id, headers })` where `envelope = { id, topic, headers, createdAt, payload }`; throws on any error (outbox retries).
- [ ] **Step 1: Failing tests** — `audited-events.spec.ts`: `only registered types are audited`. `audit-message.spec.ts`: `routes audit.* to nats, the rest to local`; `auditHeaders strips control chars and caps the user agent at 512`; `omits missing values`. UoW int: `an audited event also writes an audit.<type> copy with its own id, no key and the request headers`; `an audited but unpublished event writes only the audit copy`; `audit copies have no key`. JetStream int (real NATS, stream `AUDIT_TEST_<random>` deleted in afterAll): `publish stores the envelope with Nats-Msg-Id = message id`; `publishing the same id twice stores it once`; `publish throws when NATS is unreachable` (client on `nats://127.0.0.1:1`, short timeout).
- [ ] **Step 2:** `pnpm vitest run --project unit src/shared && pnpm vitest run --project integration test/integration/unit-of-work.int-spec.ts test/integration/jetstream-transport.int-spec.ts` → FAIL.
- [ ] **Step 3:** Implement; `PersistenceModule` factory gets `transports: { nats: new JetStreamTransport(natsClient) }` and `route: routeOf`; `NatsModule` closes the client `onApplicationShutdown`.
- [ ] **Step 4:** same commands → PASS; existing `pnpm test:int` still green.

### Task 2: `AuditRecorder` and failed-login records

**Files:**
- Modify: `src/shared/application/ports.ts` (`AUDIT_RECORDER` / `AuditRecorder`)
- Create: `src/shared/infrastructure/audit/outbox-audit-recorder.ts`; provide in `PersistenceModule`
- Modify: `src/modules/identity/application/verify-credentials.use-case.ts` (+ spec), `identity-core.module.ts`
- Modify: `src/modules/session/application/verify-mfa-challenge.use-case.ts` (+ spec), `session-core.module.ts`
- Modify: `src/modules/federation/application/complete-google-authorization.use-case.ts` (+ spec), `federation-core.module.ts`
- Add a fake `recordingAuditRecorder()` to `src/shared/application/audit.test-support.ts`
- Test: `test/integration/audit-recorder.int-spec.ts`

**Interfaces:**
- `type AuditEntry = { action: string; outcome: 'success' | 'failure'; subjectUserId?: string | null; orgId?: string | null; metadata?: Record<string, string | number | boolean | null> }`
- `interface AuditRecorder { record(entry: AuditEntry): Promise<void> }` — adds one outbox message `{ id: UUIDv7, topic: 'audit.' + action, key: null, payload: { type: action, occurredAt, outcome, payload: { userId?, orgId?, ...metadata } }, headers: auditHeaders(ctx) }` with the plain DataSource manager (auto-commit), then `outbox.notify()`. Never throws into the caller: a failure is logged at `error` and swallowed (a login answer must not depend on audit storage). The writer treats `outcome` from this payload over the catalog default.
- Calls:
  - `VerifyCredentialsUseCase`: before returning `InvalidCredentialsError` / `AccountLockedError` → `record({ action: 'session.login_failed', outcome: 'failure', subjectUserId: user?.id ?? null, metadata: { reason, ...(user ? {} : { emailHash }) } })`. `emailHash` = sha256 hex of the normalized email (raw input lower-cased + trimmed when it is not a valid email).
  - `VerifyMfaChallengeUseCase`: on `MfaInvalidCodeError` from the second factor → `reason: 'mfa_invalid_code'`, subject = challenge user.
  - `CompleteGoogleAuthorizationUseCase` (login intent only, after the state check): any error → `reason: 'federated'`, `metadata.code = error.code`, subject when known.
- [ ] **Step 1: Failing tests** — verify-credentials spec: `wrong password records login_failed with the user`, `unknown email records login_failed with emailHash and no subject`, `locked account records reason account_locked`, `success records nothing`. verify-mfa spec: `wrong code records mfa_invalid_code`. complete-google spec: `AccountExists on login records federated login_failed`, `StateInvalid records nothing` (no user context, cheap DoS vector). Recorder int: `writes one audit.session.login_failed outbox message with no key and the request headers`; `a storage failure is swallowed` (closed DataSource stub).
- [ ] **Step 2:** run unit + int → FAIL. **Step 3:** implement. **Step 4:** → PASS.

### Task 3: Missing domain events + registering what is audited

**Files:**
- Modify: `src/modules/organization/domain/membership.ts`, `role.ts`, `organization.ts` (+ specs); the use cases that call them (`update-member`, `remove-member`, `create-role`, `update-role`, `delete-role`, `update-org-settings`) to pass `now`
- Modify: `typeorm-membership.repository.ts`, `typeorm-role.repository.ts`: `delete()` calls `this.tx.track(aggregate)` so removal events flush
- Modify: `src/modules/session/domain/session.ts` (+ spec): `session.started` payload `{ userId, orgId?, amr }`
- Modify: each core module's `onModuleInit` to `audited.register(...)` its rows of the event map: identity, session, mfa, organization, federation

**Interfaces:**
- Membership: `replaceRoles(roleIds, now)` raises `organization.member_roles_changed { orgId, userId, roleIds }` when changed; `suspend(now)` / `reactivate(now)` raise `member_suspended` / `member_reactivated { orgId, userId }`; new `remove(now)` raises `member_removed { orgId, userId }` (called by RemoveMemberUseCase before `delete`).
- Role: `create` raises `organization.role_created { orgId, roleId, key }`; `rename`/`setPermissions` gain `now` and raise one `organization.role_updated { orgId, roleId, permissions }` per changing call; new `delete(now)` raises `role_deleted { orgId, roleId, key }`. System roles (orgId null) never raise (they are seeded, not edited).
- Organization: `requireMfa(required, now)` raises `organization.settings_changed { orgId, mfaRequired }` only when it changed.
- No new OutboxTopics registrations (no local consumers): these events reach the outbox only as audit copies.
- [ ] **Step 1: Failing tests** — aggregate specs: one `it` per new event (raised once, not raised when nothing changed). Use-case specs where they assert events today get the new expectations. One int test in `organization-repositories.int-spec.ts`: `deleting a membership flushes member_removed to the outbox` (with `audited.register('organization.member_removed')` in the test module).
- [ ] **Step 2:** `pnpm vitest run --project unit src/modules` → FAIL. **Step 3:** implement. **Step 4:** unit + `pnpm test:int` → PASS.

### Task 4: `audit` module — batched `AuditWriter`

**Files:**
- Create: `src/modules/audit/domain/audit-record.ts` (+ spec) — `toAuditRow(envelope)` pure mapping
- Create: `src/modules/audit/application/ports.ts` (`AUDIT_LOG_WRITER` / `AuditLogWriter { insertMany(rows): Promise<number> }`, `AUDIT_FEED` / `AuditFeed { fetch(max, expiresMs): Promise<FeedMessage[]> }`), `write-audit-batch.use-case.ts` (+ spec)
- Create: `src/modules/audit/infrastructure/pg-audit-log-writer.ts`, `jetstream-audit-feed.ts`, `audit-writer.loop.ts`
- Create: `src/modules/audit/audit-policy.ts` → `AUDIT_POLICY = { batchSize: 500, batchWaitMs: 200, idleBackoffMs: 1000 }` in `domain/audit-policy.ts`
- Create: `src/modules/audit/audit-worker.module.ts`; add to the `worker` role in `src/app.module.ts`; readiness `nats`
- Test: `test/integration/audit-writer.int-spec.ts` (real NATS stream `AUDIT_TEST_<random>` + real PG)

**Interfaces:**
- `type AuditRow = { id; occurredAt: Date; orgId: string | null; actorUserId: string | null; subjectUserId: string | null; action: string; outcome: 'success' | 'failure'; ip: string | null; userAgent: string | null; requestId: string | null; metadata: Record<string, unknown> }`
- `toAuditRow(envelope: unknown): Result<AuditRow, 'malformed'>` — envelope `{ id, topic, headers, createdAt, payload }`; `action` = topic without `audit.`; `occurredAt` = `payload.occurredAt` (ISO) else `createdAt`; outcome = `payload.outcome` if valid, else `failure` for `session.refresh_reuse_detected`/`session.login_failed`, else `success`; `ip` kept only if `net.isIP()`; ids validated as UUIDs (else null); subject/org/metadata rules from the event map.
- `FeedMessage = { data: unknown; ack(): void; nak(): void; term(): void }`
- `WriteAuditBatchUseCase.execute(): Promise<{ written: number; terminated: number; fetched: number }>` — fetch(500, 200) → map; malformed → `term()`; `insertMany(valid)`; success → ack all valid; insert throws → `nak()` all valid and rethrow.
- `PgAuditLogWriter.insertMany`: one statement `INSERT INTO audit_logs (...) SELECT * FROM unnest($1::uuid[], $2::timestamptz[], ...) ON CONFLICT DO NOTHING` (no parameter-count limit at 500 rows); returns inserted count.
- `JetStreamAuditFeed`: durable pull consumer `audit-writer` (AckExplicit, ack_wait 30 s, max_ack_pending 5000) on the configured stream, `consumer.fetch({ max_messages, expires })`.
- `AuditWriterLoop` (worker only): `onApplicationBootstrap` starts `while (!stopped) { const r = await useCase.execute(); if (r.fetched === 0) await sleep(idleBackoffMs) }` with errors logged and backed off; `onApplicationShutdown` stops it. Tests call the use case directly.
- [ ] **Step 1: Failing tests** — `audit-record.spec.ts`: `maps session.started with subject, org, amr metadata and headers`, `password_changed takes the subject from the User aggregate id`, `reuse_detected is a failure`, `recorder payload outcome wins`, `invalid ip / non-uuid actor → null`, `missing id or topic → malformed`. Use-case spec (fakes): `acks only after the insert`, `malformed messages are terminated, the rest inserted`, `insert failure naks every valid message and rethrows`, `takes at most 500 per batch`. Int: `writes a batch from NATS into audit_logs`, `running twice over the same messages keeps one row` (publish same envelope twice with different Nats-Msg-Id → still one row), `poison message is terminated, the batch still lands`, `insert failure naks the batch; the retry writes once` (writer with a failing `insertMany` once, then the real one).
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** `pnpm vitest run --project unit src/modules/audit && pnpm vitest run --project integration test/integration/audit-writer.int-spec.ts` → PASS.

### Task 5: End-to-end "exactly one row per event type" + docs

**Files:**
- Test: `test/e2e/audit-trail.e2e-spec.ts` — app `APP_ROLE: 'api'` + login/session/federation-less HTTP modules + `IdentityWorkerModule`, `OrganizationWorkerModule`, `RevocationWorkerModule`, `AuditWorkerModule`; purge the `AUDIT` stream in `beforeAll`; drive the flows, then `relay.runOnce()` + `WriteAuditBatchUseCase.execute()` until idle.
- Docs: roadmap Phase 10 (tick the first four bullets + first "Done when", note 10b), `.claude/rules/architecture.md` (audit rule), `CLAUDE.md` (stream name / NATS needed for int+e2e), `.env.example` (`AUDIT_STREAM`)

- [ ] **Step 1: Failing e2e** — one user + one org, then: failed password login, password login, change password, enroll + disable TOTP, revoke a session, refresh-token reuse, invite + accept (member_added), change the member's roles, suspend, reactivate, remove, create / update / delete a custom role, enable `mfaRequired`. Assert per action, filtered by the test's user/org ids: `SELECT action, count(*) FROM audit_logs ... GROUP BY action` equals the expected map (each = 1 where the flow triggered it once; `session.started` and `session.revoked` counted exactly), the login_failed row has `outcome = 'failure'` and an `ip`, the role-change row has `actor_user_id` = owner and `org_id` = org. Then run the writer again and re-publish (reset `nest_outbox` attempts is not needed: re-run `relay.runOnce()` + writer) → counts unchanged.
- [ ] **Step 2:** `pnpm vitest run --project e2e test/e2e/audit-trail.e2e-spec.ts` → FAIL before Tasks 1–4 are wired into roles (expected only if run early; at this point it should pass — a failing first run here is a wiring bug, debug it).
- [ ] **Step 3:** Gate: `pnpm format && pnpm lint && pnpm exec tsc --noEmit && pnpm test && pnpm test:int && pnpm test:e2e && pnpm build && pnpm openapi:export` → all green; docs updated.
