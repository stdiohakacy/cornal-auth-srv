# Phase 10b — Audit Partitions & Query API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep `audit_logs` partitions ahead of time and retired after 13 months, and let org admins read their org's audit log at `GET /iam/orgs/:orgId/audit` (replica, cursor pagination, `audit:read`) through `audit_logs_org_idx`.

**Architecture:** A worker-only `AuditPartitionJob` (`@Interval`, also once at bootstrap) computes month boundaries in UTC from the `Clock`, creates the current + next 2 monthly partitions with `CREATE TABLE IF NOT EXISTS … PARTITION OF`, detaches partitions whose upper bound is ≤ (current month − 13), and logs an error when `audit_logs_default` holds rows. A `READ_DATA_SOURCE` (second DataSource on `DATABASE_REPLICA_URL`, or the primary when unset) serves `ListOrgAuditUseCase` through a keyset-paginated query `WHERE org_id = $1 AND (occurred_at, id) < (cursor) ORDER BY occurred_at DESC, id DESC`.

**Tech Stack:** NestJS 12, TypeORM `DataSource`, `@nestjs/schedule` (worker only), PostgreSQL 17 declarative partitioning, Zod contracts, Vitest. No new packages.

**Spec:** `../CORNAL_AUTH_SYSTEM_DESIGN.md` §2.3 (`audit_logs` partitions, BRIN, `audit_logs_org_idx`, retention by DETACH/DROP), §2.4 point 6 (replica for audit reads), §3.3 (idempotent jobs, no lock); roadmap Phase 10 bullets 5–6 and the second "Done when" (`EXPLAIN` uses `audit_logs_org_idx`).

## Global Constraints

- Partitions: monthly, UTC boundaries, name `audit_logs_YYYY_MM`; current month + **2 ahead**; detach partitions **older than 13 months** (upper bound ≤ first day of current month − 13 months). DETACH only (ops drop the detached tables); never DROP from code.
- Alert = `Logger.error` (log-based alerting, like `OutboxDeadLetterAlerts`) whenever `audit_logs_default` is not empty.
- Job is idempotent and lock-free: every worker may run it; concurrent CREATE uses `IF NOT EXISTS`, a concurrent DETACH that loses (`is not a partition` / undefined table) is ignored.
- Query: `org_id` from the route, which `PermissionsGuard` already matched against the token's `org`; permission `audit:read` (bit 7, in owner + admin system roles). Page size 1–100, default 50. Cursor = opaque base64url of `{ t: occurredAt ISO, id }`; a bad cursor → 400 `AUDIT.INVALID_CURSOR`.
- Reads go to `READ_DATA_SOURCE`; writes never do.
- Layering rules of `.claude/rules/architecture.md` apply.

## Review Focus

1. `audit_logs_default` already holds rows inside a month the job wants to create → PostgreSQL refuses that CREATE; the job must log it, still create the other months and still detach (Task 1 int `a month blocked by rows in the default partition is reported, the others are created`).
2. Two workers run the job at the same time → no error escapes, every partition exists once (Task 1 int `two concurrent runs both succeed`).
3. Rows sharing the same `occurred_at` across a page boundary → no row skipped or repeated (Task 2 int `ties on occurred_at are paged by id without gaps`).
4. A cursor forged or truncated by the client → 400, never a 500 or a SQL error (Task 2 unit `malformed cursor → InvalidCursor`, Task 3 e2e `bad cursor → 400`).
5. A member without `audit:read`, or an admin of another org → 403 (`ACCESS.FORBIDDEN` / `ACCESS.ORG_MISMATCH`); rows with `org_id` NULL (failed logins, MFA) never appear in any org's log (Task 3 e2e).

---

### Task 1: Partition maintenance job

**Files:**
- Modify: `src/modules/audit/domain/audit-policy.ts` (`partitionsAhead: 2`, `retentionMonths: 13`, `partitionCheckIntervalMs: HOUR_MS`)
- Create: `src/modules/audit/domain/partition-plan.ts` (+ spec) — pure month math
- Create: `src/modules/audit/infrastructure/audit-partition.job.ts`
- Modify: `src/modules/audit/audit-worker.module.ts` (provide the job with `[DataSource, CLOCK]`)
- Test: `test/integration/audit-partitions.int-spec.ts`

**Interfaces:**
- `type MonthPartition = { name: string; from: string /* YYYY-MM-DD */; to: string }`
- `partitionsToEnsure(now: Date, ahead: number): MonthPartition[]` — current UTC month and the next `ahead` months.
- `detachCutoff(now: Date, retentionMonths: number): string` — `YYYY-MM-01` of (current UTC month − retentionMonths); a partition is retired when its upper bound ≤ cutoff.
- `class AuditPartitionJob { run(): Promise<PartitionReport> }` with `PartitionReport = { created: string[]; detached: string[]; failed: string[]; defaultRows: number }`; `@Interval('audit-partitions', AUDIT_POLICY.partitionCheckIntervalMs)` and `onApplicationBootstrap` (worker role only — the module is only loaded there). Lists attached partitions from `pg_inherits` + `pg_get_expr(relpartbound)` and parses `FROM ('…') TO ('…')`; the default partition is skipped by name. `created` lists only partitions that did not exist before.
- [ ] **Step 1: Failing tests** — `partition-plan.spec.ts`: `ensures the current month and the next two (UTC, across a year end)` (now 2026-11-29T23:30-05:00 → `audit_logs_2026_11`, `_2026_12`, `_2027_01`); `cutoff is 13 months back` (2026-11 → `2025-10-01`); `names are zero-padded`. Int (clock in 2031/2032 so nothing collides with real months; afterAll drops `audit_logs_203%` tables and deletes test rows): `creates the current and the next two partitions, idempotently` (second run `created: []`); `detaches partitions older than 13 months` (create `audit_logs_2029_06` manually, run at 2030-08 → detached, the table still exists, no longer in `pg_inherits`); `alerts when the default partition holds rows` (insert one row at 2040-01-15 → `defaultRows: 1`); `a month blocked by rows in the default partition is reported, the others are created` (row at 2033-02-10, run at 2033-01 → `failed: ['audit_logs_2033_02']`, `_2033_01` and `_2033_03` created); `two concurrent runs both succeed` (`Promise.all` of two jobs at 2034-01).
- [ ] **Step 2:** `pnpm vitest run --project unit src/modules/audit && pnpm vitest run --project integration test/integration/audit-partitions.int-spec.ts` → FAIL.
- [ ] **Step 3:** Implement. Each CREATE / DETACH is its own statement (plain `DETACH PARTITION`; `CONCURRENTLY` cannot run through PgBouncer transaction pooling); per-partition errors are caught, logged at error and listed in `failed`.
- [ ] **Step 4:** same commands → PASS.

### Task 2: Read replica + org audit query

**Files:**
- Create: `src/shared/infrastructure/persistence/read-data-source.ts` — `READ_DATA_SOURCE` provider in `PersistenceModule` (exported); a second `DataSource` (`type: 'postgres'`, `url: DATABASE_REPLICA_URL`, `extra.max: DB_POOL_MAX`, no entities) initialized at boot and destroyed on shutdown, or the primary `DataSource` when the URL is unset
- Modify: `src/contracts/error-codes.ts` + `error-status.ts` (`AuditErrorCode.InvalidCursor = 'AUDIT.INVALID_CURSOR'` → 400)
- Create: `src/modules/audit/domain/audit.errors.ts`, `src/modules/audit/application/audit-cursor.ts` (+ spec), `list-org-audit.use-case.ts` (+ spec), add `AUDIT_LOG_READER` port to `application/ports.ts`
- Create: `src/modules/audit/infrastructure/pg-audit-log-reader.ts`
- Test: `test/integration/audit-query.int-spec.ts`

**Interfaces:**
- `type AuditEntry = { id; occurredAt: Date; action; outcome: 'success' | 'failure'; actorUserId: string | null; subjectUserId: string | null; ip: string | null; userAgent: string | null; metadata: Record<string, unknown> }` (name `AuditLogEntry` to avoid the shared `AuditEntry`).
- `encodeCursor({ occurredAt: Date; id: string }): string`; `decodeCursor(raw: string): Result<{ occurredAt: Date; id: string }, InvalidCursorError>` — strict: base64url JSON `{ t, id }`, valid ISO date, UUID id.
- `interface AuditLogReader { pageForOrg(input: { orgId: string; limit: number; before?: { occurredAt: Date; id: string } }): Promise<AuditLogEntry[]> }` — SQL `SELECT … FROM audit_logs WHERE org_id = $1 [AND (occurred_at, id) < ($2, $3)] ORDER BY occurred_at DESC, id DESC LIMIT $n`.
- `ListOrgAuditUseCase.execute({ orgId; limit?: number; cursor?: string }): Promise<Result<{ entries: AuditLogEntry[]; nextCursor: string | null }, InvalidCursorError>>` — reads `limit + 1` to know whether a next page exists; `nextCursor` = cursor of the last returned entry.
- [ ] **Step 1: Failing tests** — cursor spec: `round-trips`, `malformed cursor → InvalidCursor` (not base64, not JSON, bad date, bad uuid, extra keys). Use-case spec (fake reader): `returns nextCursor only when there is another page`, `limit defaults to 50`. Int (real PG, rows inserted directly): `pages an org newest first and stops`, `ties on occurred_at are paged by id without gaps` (5 rows with one timestamp, pages of 2 → all 5 once), `other orgs and org-less rows are excluded`, `the plan uses audit_logs_org_idx` — `EXPLAIN (FORMAT JSON)` of the reader's SQL inside a transaction with `SET LOCAL enable_seqscan = off`; collect the `Index Name`s from the plan tree and assert at least one is a partition of `audit_logs_org_idx` (names from `pg_inherits` where `inhparent = 'audit_logs_org_idx'::regclass`).
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** `pnpm vitest run --project unit src/modules/audit && pnpm vitest run --project integration test/integration/audit-query.int-spec.ts` → PASS.

### Task 3: `GET /iam/orgs/:orgId/audit` + docs

**Files:**
- Create: `src/contracts/audit.schemas.ts` — `AuditQuerySchema` (`limit` coerced int 1–100 optional, `cursor` string 1–512 optional; strict), `AuditPageResponseSchema` (`entries[]` with ISO `occurredAt`, `nextCursor: string | null`)
- Create: `src/modules/audit/presentation/org-audit.controller.ts`, `src/modules/audit/audit-api.module.ts` (imports `SessionGuardModule`, `ThrottlingModule`; provides reader on `READ_DATA_SOURCE` + use case); add to the `api` role in `src/app.module.ts`
- Modify: `src/shared/infrastructure/throttling/rate-limits.ts` (`audit: { ip: 120/min }`)
- Test: `test/e2e/org-audit.e2e-spec.ts`
- Docs: roadmap Phase 10 (bullets 5–6, second "Done when", Phase 10 ✅), `.claude/rules/architecture.md` (replica + partitions rule), `.env.example` (`DATABASE_REPLICA_URL` comment)

**Interfaces:**
- Route: `@Get('iam/orgs/:orgId/audit')`, guards `AppThrottlerGuard, AccessTokenGuard, PermissionsGuard`, `@RequirePermissions('audit:read')`, `@ApiResult(AuditPageResponseSchema)`, `@ApiErrors(AuditErrorCode.InvalidCursor)`.
- [ ] **Step 1: Failing e2e** — app `api` role + login modules + `AuditWorkerModule`; purge the `AUDIT` stream; owner creates an org, creates + deletes a custom role, enables `mfaRequired` (3 org rows) → flush (relay + writer). Tests: `owner reads the org log newest first, two per page, with a working cursor` (`limit=2`: page 1 has 2 entries + `nextCursor`, page 2 has the rest + `nextCursor: null`; actions match, `actorUserId` = owner); `a member without audit:read → 403 ACCESS.FORBIDDEN`; `a token for another org → 403 ACCESS.ORG_MISMATCH`; `bad cursor → 400 AUDIT.INVALID_CURSOR`; `limit=0 or 101 → 422`; `org-less rows (the owner's failed login) are not listed`.
- [ ] **Step 2:** `pnpm vitest run --project e2e test/e2e/org-audit.e2e-spec.ts` → FAIL (404).
- [ ] **Step 3:** Implement controller + module wiring.
- [ ] **Step 4:** Gate: `pnpm format && pnpm lint && pnpm exec tsc --noEmit && pnpm test && pnpm test:int && pnpm test:e2e && pnpm build && pnpm openapi:export` → green; docs updated.
