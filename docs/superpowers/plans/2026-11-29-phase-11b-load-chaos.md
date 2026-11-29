# Phase 11b — Load Tests, Chaos Tests & NFR Report Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Measure every NFR of the SD on this machine — verify at 10k RPS, login at 150 RPS (p99 < 300 ms), refresh at 250 RPS, revocation < 5 s, and the SD§1.3 failure modes — fix what the drills expose, and record the numbers in one report.

**Architecture:** Two new harnesses next to the existing ones. `pnpm bench:auth` (`scripts/bench/run-auth-bench.mjs`) creates a throwaway `cornal_auth_bench` database, migrates it, seeds verified users with one precomputed Argon2 hash, starts a real `login`-role auth-srv process, pre-mints refresh tokens, then runs two k6 scripts in the `bench` profile container and scrapes `/metrics` after each run. `pnpm test:chaos` is a new Vitest project (`test/chaos/*.chaos-spec.ts`, sequential, long timeouts) that runs auth-srv in-process on the gateway port and stops/starts compose services (Redis, PostgreSQL, NATS) and the app itself, asserting the SD§1.3 behaviour; every test restores what it stopped in `finally`.

**Tech Stack:** k6 `grafana/k6:2.3.0` (compose `bench` profile), Node 24 scripts on `dist/`, Vitest, docker compose. No new packages.

**Spec:** `../CORNAL_AUTH_SYSTEM_DESIGN.md` §0.2 (capacity), §1.3 (failure modes), §1.4 (agent numbers); roadmap Phase 11 bullets "Load tests" and "Chaos tests", and "Done when: every NFR in the SD table is measured and recorded". 11c = Kustomize manifests, HA configs, runbooks (+ their rehearsal).

## Global Constraints

- Targets (SD): verify p99 < 30 ms at 10k RPS; login p99 < 300 ms at 150 RPS; refresh 250 RPS with < 0.1 % errors; revocation < 5 s end to end.
- Load numbers are **reported, not gated** except where a gate already exists (`agent.js`): one laptop runs k6, Envoy, the agent and auth-srv, so thresholds print pass/fail but do not fail the command; the report states the machine.
- Bench data never touches the dev or test databases: `cornal_auth_bench` is dropped and recreated by every run.
- Rate limits stay on during the bench; k6 spreads load over synthetic client IPs (`X-Forwarded-For`, auth-srv started with `TRUST_PROXY=true` for the bench only) and over enough users that the per-email limits (10 / 15 min, 5 / min per IP+email) never trigger.
- Chaos tests change shared compose services: they run only through `pnpm test:chaos`, never inside `test:all`, and always restart what they stopped.
- PG failover drill: the compose stack has a single PostgreSQL. The drill is **primary outage and recovery** (stop → requests fail fast → start → auth-srv recovers without restart). The standby promotion itself (Patroni / RDS Multi-AZ) is infrastructure: its runbook belongs to 11c.

## Review Focus

1. PostgreSQL down: login/refresh must answer 503 + `Retry-After`, never 500, and must not hang past a few seconds (Task 3 chaos `PG down → login 503 fast; tokens still pass Envoy; recovery without restart`; Task 3 unit for the filter mapping).
2. Redis down: login is refused (lockout counter fails closed — SD rule "never fail-open on lockout") and the report must say so explicitly, because it is an availability cost of the design (Task 3 chaos `Redis down → login 503, refresh OK, rate limits degrade`).
3. auth-srv gone entirely: tokens keep working through Envoy until the agent's feed goes stale; `/admin/*` fails closed after 30 s (Task 3 chaos `auth-srv down → verify keeps working`).
4. NATS down: audited actions still succeed; their rows appear once NATS returns, none lost or doubled (Task 3 chaos `NATS down → audit delayed, not lost`).
5. Bench tooling regression from 11a: the bench agent's admin port (9902) collides with `AGENT_METRICS_PORT`'s default inside its container and with the gateway agent's host mapping (Task 1 `pnpm bench:agent` runs again).

---

### Task 1: Fix the bench port clash + `bench:auth` runner (DB, seed, app)

**Files:**
- Modify: `docker-compose.yml` — `authz-agent-tcp`: keep `9191:9191`; admin port `9904` (container + host, healthcheck), `AGENT_METRICS_PORT: '9905'` (container + host), so nothing collides with the gateway agent's `9901`/`9902`; `scripts/bench/run-bench.mjs` waits on `localhost:9904/readyz`
- Create: `scripts/bench/bench-db.mjs` — `createBenchDatabase(baseUrl): Promise<string>` (drop/create `cornal_auth_bench` through `DATABASE_DIRECT_URL`, run `dist/database/migrate.js` against it), `seedUsers(url, count, passwordHash): Promise<string[]>` (one multi-row INSERT into `users` (`email_verified_at = now()`) + `password_credentials`)
- Create: `scripts/bench/run-auth-bench.mjs` + `package.json` script `"bench:auth": "node scripts/bench/run-auth-bench.mjs"`; hash = `Argon2PasswordHasher` from `dist/` hashing the bench password once
- Create: `bench/results/.gitignore` (`*` except itself)

**Interfaces:**
- Runner env for the app: `APP_ROLE=login`, `PORT=3902`, `METRICS_PORT=9465`, `DATABASE_URL`/`DATABASE_DIRECT_URL` = bench DB (direct, no PgBouncer: PgBouncer points at the dev DB name; ruling if PgBouncer is required), `TRUST_PROXY=true`, `PASSWORD_BREACH_CHECK=false`, `OUTBOX_RELAY_ENABLED=false`, `UV_THREADPOOL_SIZE` = `availableParallelism()`, `LOG_LEVEL=warn`.
- Seeds `BENCH_USERS = 4000` users `bench-<n>@bench.local`; writes `bench/results/users.json` (emails) for k6 (`SharedArray`).
- [ ] **Step 1:** `pnpm build && pnpm bench:agent` → FAIL today (port clash) — record the failure output.
- [ ] **Step 2:** fix compose + runner; `pnpm bench:agent` → agent.js thresholds met as in SD§1.4.
- [ ] **Step 3:** `pnpm bench:auth --dry-run` (flag: seed + start + `/health/ready` + one login, no k6) → prints `ready: 4000 users, 1 login 200`.

### Task 2: k6 login and refresh scenarios

**Files:**
- Create: `bench/k6/login.js` — `constant-arrival-rate` 150 / s, 60 s, preAllocatedVUs 100, maxVUs 400; each iteration: user `users[iteration % users.length]`, `X-Forwarded-For` = `10.<a>.<b>.<c>` derived from the iteration (distinct per request), `x-client-type: mobile`; check 200; thresholds (reported): `http_req_duration{scenario:login}: p(99)<300`, `http_req_failed<0.001`
- Create: `bench/k6/refresh.js` — `constant-arrival-rate` 250 / s, 60 s, maxVUs = number of pre-minted tokens; each VU owns `tokens[__VU - 1]` and keeps the rotated token in a module variable (sequential per VU → no 409); thresholds (reported): `p(99)<100`, `http_req_failed<0.001`
- Modify: `run-auth-bench.mjs` — mints `REFRESH_SESSIONS = 400` refresh tokens with real logins (paced 50 / s) into `bench/results/refresh-tokens.json`; runs both scripts with `--summary-export /results/<name>.json` (volume `./bench/results:/results`); after each, scrapes `http://localhost:9465/metrics` into `bench/results/<name>.metrics.txt`; prints a summary table (rate achieved, p50/p95/p99, error %, 503 count, `nodejs_eventloop_lag_p99_seconds`, `auth_hash_admission_queued` max seen)
- Modify: `docker-compose.yml` `k6` service volume for results
- [ ] **Step 1:** `pnpm build && pnpm bench:auth` → both scenarios run to completion; summaries written.
- [ ] **Step 2:** if login misses p99 < 300 ms, run once more with `HASH_MAX_CONCURRENCY` = cores and note both runs (no code change is "tuning" unless it is a bug: an error rate > 0.1 % that is not 503 shedding is a bug → systematic-debugging, failing test, fix).

### Task 3: Chaos harness, drills and fixes

**Files:**
- Modify: `vitest.config.ts` — project `chaos` (`test/chaos/**/*.chaos-spec.ts`, global setup like gateway, `fileParallelism: false`, `testTimeout: 120_000`); `package.json` `"test:chaos": "vitest run --project chaos"`
- Create: `test/chaos/support/chaos.ts` — `stopService(name)`, `startService(name)` (compose, waits for healthy), `withServiceStopped(name, fn)` (always restarts), `timeUntil(probe, accept, withinMs): Promise<number>` (elapsed ms)
- Create: `test/chaos/failure-modes.chaos-spec.ts` — needs `--profile gateway` up; auth-srv in-process on `AUTH_SRV_PORT` (like `envoy.gw-spec.ts`), worker modules imported, real NATS
- Possible fix (Review Focus 1): `src/shared/infrastructure/http/app-exception.filter.ts` maps database connection failures (`QueryFailedError`/driver errors with codes `ECONNREFUSED`, `ETIMEDOUT`, `57P01`, `57P03`, `08006`, `08001`, TypeORM "Connection terminated") to 503 + `Retry-After: 1` via a helper `isDatabaseUnavailable(error)` in `pg-errors.ts` (unit-tested), and `DB_CONNECT_TIMEOUT_MS` (default 2000) passed as `extra.connectionTimeoutMillis`
- Test: `src/shared/infrastructure/persistence/pg-errors.spec.ts` (new cases), `app-exception.filter.spec.ts` if present

**Interfaces:**
- Drills (each records elapsed times into `bench/results/chaos.json` through a small `record(name, values)` helper, read by Task 4):
  1. `auth-srv down → verify keeps working`: close the app → a valid token through Envoy stays 200 for 25 s (feed stale < 30 s); `/admin/x` becomes 503 after the stale window (> 30 s, poll up to 40 s); restart the app → agent ready again; record times.
  2. `PG down → login 503 fast; tokens still pass Envoy; recovery without restart`: stop `postgres` → `POST /auth/login` answers 503 with `Retry-After` within 3 s; Envoy still 200 for a valid token; start `postgres` → login 200 within 30 s, same app instance; record time-to-503 and time-to-recover.
  3. `Redis down → login 503, refresh OK, rate limits degrade`: stop `redis` (the app's Redis is the main one in this suite) → login 503 (lockout fails closed), refresh 200, `/auth/register` still rate limited per pod (half limit); start → login 200 within 10 s.
  4. `worker down → backlog drains on restart`: with only `api` role modules running, perform an audited action and a registration; assert outbox pending > 0; start the worker modules (second in-process app with the worker modules) → verification email sent and audit row written within 10 s.
  5. `NATS down → audit delayed, not lost`: stop `nats` → change a role (audited) → relay attempts fail (attempts > 0 on the `audit.*` message) → start `nats` → after relay + writer, exactly one audit row.
- [ ] **Step 1:** write the drills; run `pnpm test:chaos` → record which fail (expected: drill 2 returns 500 today).
- [ ] **Step 2:** for each failure: failing unit test at the lowest tier (e.g. `isDatabaseUnavailable` cases) → fix → drill green.
- [ ] **Step 3:** `pnpm test:chaos` → 5/5; `pnpm test && pnpm test:int && pnpm test:e2e` still green.

### Task 4: NFR report + docs

**Files:**
- Create: `docs/ops/nfr-report.md` — machine and versions; one table per NFR: target, measured (bench:agent agent + Envoy, bench:auth login + refresh, revocation timings from the gateway suite's `rejects a revoked device through Envoy within 5s` instrumented to print the measured ms, chaos drill times), verdict (met / not met on this machine / not measurable locally → owner in 11c); the explicit availability costs (Redis down ⇒ no logins; PG failover tooling not exercised locally)
- Modify: `test/gateway/envoy.gw-spec.ts` — the two revocation tests log the measured latency through the chaos `record()` helper (no new assertions)
- Modify: roadmap Phase 11 (tick Load tests + Chaos tests, note 11b), `CLAUDE.md` (`pnpm bench:auth`, `pnpm test:chaos`, both need the gateway/bench profiles), `.claude/rules/architecture.md` (DB-unavailable → 503 rule, if Task 3 adds it)
- [ ] **Step 1:** run `pnpm bench:agent`, `pnpm bench:auth`, `pnpm test:gateway`, `pnpm test:chaos`; fill the report from `bench/results/`.
- [ ] **Step 2:** Gate: `pnpm format && pnpm lint && pnpm exec tsc --noEmit && pnpm test && pnpm test:int && pnpm test:e2e && pnpm build && pnpm openapi:export && pnpm test:gateway && pnpm test:chaos` → green.
