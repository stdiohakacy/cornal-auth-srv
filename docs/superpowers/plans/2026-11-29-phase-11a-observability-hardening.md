# Phase 11a — Observability, Hardening & Security Tests Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every NFR signal named in the roadmap is exported as a Prometheus metric (auth-srv and authz-agent), Redis-backed flows fail with 503 instead of 500, and every threat in the roadmap's security list has a named, passing test.

**Architecture:** `prom-client` registries. auth-srv: a global `MetricsModule` (one `Registry`, default Node metrics including event-loop delay), an Express middleware for HTTP counts/latency, counters fed from the places that already see the facts (exception filter → error codes, unit of work → event types, audit recorder → login failures), and gauges that read state on scrape (hash gate, outbox tables, revocation feed). `/metrics` is served by a separate `node:http` listener on `METRICS_PORT` (never behind the gateway). The agent exports its own metrics; in cluster mode the primary serves the aggregated `/metrics` through `AggregatorRegistry`. Redis adapters that cannot degrade (MFA challenge, OIDC state) turn connection failures into `ServiceBusyError` (503 + `Retry-After`).

**Tech Stack:** `prom-client@15.1.3` (new), Node 24, NestJS 12, Vitest; existing docker compose for int/e2e.

**Spec:** `../CORNAL_AUTH_SYSTEM_DESIGN.md` §1.3 (failure modes), §1.4 (agent numbers), §5 security table; roadmap Phase 11 bullets "Observability" and "Security tests". 11b = k6 load + chaos + NFR table; 11c = Kustomize manifests + HA configs + runbooks.

## Global Constraints

- `prom-client@15.1.3` pinned (≥ 14 days). The agent may import it (not `@nestjs/*`, typeorm or pg — `agent-imports.spec.ts` stays green).
- `/metrics` only on `METRICS_PORT` (auth-srv, default `9464`, `0` = off) and on the agent's admin side (`AGENT_METRICS_PORT`, default `9902`); never on the public port, never routed by Envoy.
- Label cardinality is bounded: HTTP `route` = the Express route template (`/iam/orgs/:orgId/audit`) or `unmatched`; `code` = `ErrorCode` values; `type` = registered event types; no user, org or token values in labels.
- Metric names (exact):
  - `http_requests_total{method,route,status}`, `http_request_duration_seconds{method,route}` (histogram)
  - `auth_domain_errors_total{code}`, `auth_domain_events_total{type}`, `auth_login_failures_total{reason}`
  - `auth_hash_admission_in_flight`, `auth_hash_admission_queued`
  - `auth_outbox_pending_messages`, `auth_outbox_dead_letters` (worker role only)
  - `auth_revocation_feed_stale_seconds`, `auth_revocation_lag_seconds` (histogram)
  - `audit_rows_written_total`, `audit_batch_failures_total`
  - agent: `authz_decisions_total{result}` (`allow` | `deny` | `stale_open` | `stale_closed` | `error`), `authz_check_duration_seconds` (histogram), `authz_feed_stale_seconds`, `authz_revocation_lag_seconds` (histogram), `authz_jwks_loaded` (0/1)
  - plus `collectDefaultMetrics()` (`nodejs_eventloop_lag_*`, heap, GC) in both processes
- Derived signals (documented, not new metrics): 503 rate = `http_requests_total{status="503"}`; refresh 409 rate = `auth_domain_errors_total{code="SESSION.REFRESH_CONFLICT"}`; reuse rate = `auth_domain_events_total{type="session.refresh_reuse_detected"}`; credential-stuffing signal for the WAF CAPTCHA = rate of `auth_login_failures_total`.

## Review Focus

1. A scrape while PostgreSQL is down → `/metrics` still answers (outbox gauges fall back to `-1` and log once), it never hangs the scrape past 2 s (Task 2 int `outbox gauges report -1 when the database is unreachable`).
2. Unknown routes (scanners hitting random paths) must not create new label values (Task 1 e2e `unknown paths are counted as route="unmatched"`).
3. Agent in cluster mode: one scrape returns the sum over workers, not one random worker's view (Task 3 int `cluster primary aggregates both workers' decision counts`).
4. Redis down during MFA verify or the Google callback → 503 with `Retry-After`, not 500 (Task 4 int/e2e).
5. The audit writer with NATS down backs off exponentially instead of logging every second (Task 4 unit `backoff doubles up to 30 s and resets after a success`).

---

### Task 1: Metrics core (auth-srv)

**Files:**
- `pnpm add prom-client@15.1.3`
- Create: `src/shared/infrastructure/metrics/metrics.module.ts` (global: `MetricsRegistry` = `prom-client` `Registry` with `collectDefaultMetrics`), `http-metrics.middleware.ts`, `metrics-server.ts` (`startMetricsServer(registry, port): Promise<Server | undefined>`), `app-metrics.ts` (the counters/histograms above, created once on the registry; exported as `AppMetrics` provider)
- Modify: `src/config/env.schema.ts` (`METRICS_PORT` int 0–65535, default 9464; test config `0`), `src/app.module.ts` (import `MetricsModule`), `configure-http.ts` (register middleware before routes), `src/main.ts` (start/close the metrics server), `app-exception.filter.ts` (inc `auth_domain_errors_total{code}` for every DomainError response), `typeorm-unit-of-work.ts` (inc `auth_domain_events_total{type}` for each flushed event that is published or audited), `outbox-audit-recorder.ts` (inc `auth_login_failures_total{reason}` when `action === 'session.login_failed'`, reason from metadata or `unknown`)
- Test: `src/shared/infrastructure/metrics/*.spec.ts`, `test/e2e/metrics.e2e-spec.ts`

**Interfaces:**
- `class AppMetrics { readonly httpRequests: Counter<'method'|'route'|'status'>; readonly httpDuration: Histogram<'method'|'route'>; readonly domainErrors: Counter<'code'>; readonly domainEvents: Counter<'type'>; readonly loginFailures: Counter<'reason'>; readonly auditRowsWritten: Counter; readonly auditBatchFailures: Counter }`
- Middleware: on `res` `finish`, `route = req.route ? req.baseUrl + req.route.path : 'unmatched'`.
- [ ] **Step 1: Failing tests** — unit: `routeLabel uses the template, unmatched otherwise`; `startMetricsServer(…, 0) starts nothing`. e2e (app with `METRICS_PORT: 0`, read `app.get(MetricsRegistry).metrics()`): `a login counts http_requests_total with the route template`; `unknown paths are counted as route="unmatched"`; `a 409 refresh conflict increments auth_domain_errors_total{code="SESSION.REFRESH_CONFLICT"}`; `a wrong password increments auth_login_failures_total{reason="invalid_credentials"}`; `refresh-token reuse increments auth_domain_events_total{type="session.refresh_reuse_detected"}`; `default metrics include nodejs_eventloop_lag_p99_seconds`. Plus `metrics-server` int-ish unit with a real port 0 listener: `GET /metrics → 200 text/plain; version=0.0.4; other paths 404`.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** `pnpm vitest run --project unit src/shared && pnpm vitest run --project e2e test/e2e/metrics.e2e-spec.ts` → PASS.

### Task 2: Component gauges (hash gate, outbox, revocation feed, audit writer)

**Files:**
- Modify: `src/modules/identity/identity-core.module.ts` (provide the `HashAdmissionGate` under its own token `HASH_ADMISSION_GATE` and register two collect-on-scrape gauges)
- Create: `src/shared/infrastructure/metrics/outbox-metrics.ts` — registered by a new `OutboxMetricsModule` imported in the `worker` role only: gauges whose `collect()` runs `SELECT count(*) FROM nest_outbox.messages` / `… dead_letters` with a 1 s `statement_timeout` (own query, `SET LOCAL` inside a short transaction); on error → value `-1`, warn at most once a minute
- Modify: `src/modules/revocation/infrastructure/revocation-feed.ts` — optional dep `onApplied?: (lagMs: number) => void` called from `#applyEntry`; `revocation-feed.module.ts` wires it to `auth_revocation_lag_seconds` and registers `auth_revocation_feed_stale_seconds` (collect: `feed.staleForMs(now) / 1000`, `+Inf` before the first sync)
- Modify: `src/modules/audit/application/write-audit-batch.use-case.ts` unchanged; `audit-writer.loop.ts` increments `audit_rows_written_total` by `written` and `audit_batch_failures_total` on a thrown batch
- Test: `test/integration/outbox-metrics.int-spec.ts`, `test/integration/revocation-feed.int-spec.ts` (extend), unit for the loop counters

**Interfaces:**
- `HASH_ADMISSION_GATE` symbol in `src/shared/infrastructure/hash-admission-gate.ts`.
- `registerOutboxGauges(registry: Registry, dataSource: DataSource): void`.
- [ ] **Step 1: Failing tests** — int: `outbox gauges count pending and dead-lettered messages`; `outbox gauges report -1 when the database is unreachable` (destroyed DataSource); revocation feed int: `onApplied receives the commit→apply lag of a stream entry`. e2e (extend metrics spec): `hash admission gauges are exported`; `auth_revocation_feed_stale_seconds is exported`. Unit: `the writer loop counts written rows and failed batches`.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** → PASS.

### Task 3: authz-agent metrics

**Files:**
- Create: `src/agent/agent-metrics.ts` — `createAgentMetrics(registry)` returning the agent counters/histograms/gauges; `startAgentMetricsServer(port, source)` where `source` is the worker registry (single process) or an `AggregatorRegistry` (cluster primary)
- Modify: `src/agent/agent-config.ts` (`AGENT_METRICS_PORT`, default 9902, 0 = off), `agent.ts` (record each decision + duration; gauges read `feed.staleForMs` / `jwks.loaded`; feed `onApplied` → lag histogram; single-process mode starts the metrics server), `supervisor.ts` (cluster primary starts the server with `AggregatorRegistry.clusterMetrics()`)
- Test: `src/agent/agent-metrics.spec.ts`, `test/integration/authz-agent.int-spec.ts` (extend)

**Interfaces:**
- Decision result mapping from `authorize()`'s outcome: allowed → `allow`; denied (bad token, revoked, stale token) → `deny`; allowed while the feed is stale → `stale_open`; refused while stale (fail-closed prefix) → `stale_closed`; thrown → `error`.
- [ ] **Step 1: Failing tests** — unit: `each decision outcome maps to its result label`. Int: `single process: /metrics on the metrics port counts allow and deny`; `cluster primary aggregates both workers' decision counts` (start the built agent with `AGENT_WORKERS=2` as a child process like the existing int test does, send N checks, scrape the primary once → sum = N); `feed stale gauge is +Inf before the first sync`.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** `pnpm vitest run --project unit src/agent && pnpm build && pnpm vitest run --project integration test/integration/authz-agent.int-spec.ts` → PASS; `agent-imports.spec.ts` green.

### Task 4: Hardening — Redis-only flows fail with 503; writer backoff

**Files:**
- Modify: `src/modules/session/infrastructure/redis-mfa-challenge-store.ts`, `src/modules/federation/infrastructure/redis-oidc-state-store.ts` — every Redis call wrapped: a connection/command failure throws `ServiceBusyError(1)`; parse errors keep their current behaviour
- Modify: `src/modules/audit/infrastructure/audit-writer.loop.ts` + `domain/audit-policy.ts` (`maxBackoffMs: 30 s`): backoff starts at `idleBackoffMs`, doubles on each consecutive failure up to 30 s, resets after a successful batch; idle (empty fetch) waits stay at `idleBackoffMs`; error logs at most once per backoff step
- Test: `test/integration/mfa-challenge-store.int-spec.ts`, `oidc-state-store.int-spec.ts` (a client on a closed port), `test/e2e/redis-outage.e2e-spec.ts` (app with `REDIS_URL` on a dead port: `POST /auth/mfa/verify` → 503 with `Retry-After: 1`; `GET /auth/oidc/google/start` with Google configured → 503), `audit-writer.loop.spec.ts`

**Interfaces:**
- `AuditWriterLoop` gains an injectable `sleep(ms)` for tests (default `node:timers/promises`).
- [ ] **Step 1: Failing tests** — int: `attempt/create/consume throw ServiceBusyError when Redis is unreachable` (both stores); e2e: as above; unit: `backoff doubles up to 30 s and resets after a success`, `idle waits stay at 1 s`.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** → PASS.

### Task 5: Security test suite + docs

**Files:**
- Create: `test/e2e/security.e2e-spec.ts` — the cases not covered elsewhere:
  - `brute force: the 5th wrong password locks the account; the right password then gets 423 IDENTITY.ACCOUNT_LOCKED` (5 attempts from different IPs, so the IP limiter is not what stops it)
  - `brute force from one IP: the per-IP+email limit answers 429 before Argon2` (6th attempt in a minute → 429 COMMON.RATE_LIMITED with `Retry-After`)
  - `credential stuffing: many emails from one IP hit the per-IP login limit (429) and every failure is counted in auth_login_failures_total`
  - `cross-tenant IDOR: an org A token on every org-scoped route of org B → 403 ACCESS.ORG_MISMATCH` (members list, roles, invitations, settings, audit — one table-driven test)
- Create: `docs/security-test-matrix.md` — one row per roadmap threat (brute force, credential stuffing + CAPTCHA signal, refresh replay, TOTP replay, cross-tenant IDOR, `x-cornal-*` spoofing, OIDC state replay, recovery-code reuse): defence → test file + test name (existing tests referenced, e.g. `session.e2e-spec.ts › reusing an old refresh token…`, `mfa-login.e2e-spec.ts › a TOTP code logs in once`, `envoy.gw-spec.ts › strips client x-cornal-* headers`).
- Create: `docs/ops/metrics.md` — metric catalog (name, type, labels, meaning, the derived signals and suggested alert thresholds: event-loop p99 > 100 ms, 503 rate > 1 %, `auth_revocation_feed_stale_seconds > 30`, dead letters > 0, refresh 409 rate spike, login failure rate > 10× baseline → WAF CAPTCHA).
- Modify: roadmap Phase 11 (tick Observability + Security tests, note 11a/11b/11c), `.claude/rules/architecture.md` (metrics rule), `CLAUDE.md` (`METRICS_PORT`, `AGENT_METRICS_PORT`), `.env.example`.
- [ ] **Step 1:** write the e2e → run → the new cases pass or expose a gap (a gap found here becomes a fix with its failing test first, ledgered).
- [ ] **Step 2:** Gate: `pnpm format && pnpm lint && pnpm exec tsc --noEmit && pnpm test && pnpm test:int && pnpm test:e2e && pnpm build && pnpm openapi:export` → green; `pnpm test:gateway` with the gateway profile (the agent changed).
