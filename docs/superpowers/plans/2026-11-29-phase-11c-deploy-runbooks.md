# Phase 11c — Deployment Manifests, HA Data Stores, Alerts & Runbooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A validated Kustomize deployment (three auth-srv roles, the gateway with its agent sidecar, PgBouncer ×2, CloudNativePG, Redis + Sentinel, NATS ×3, Prometheus Operator monitoring with tested alert rules) plus the four runbooks of the roadmap, each rehearsed once against the local stack.

**Architecture:** `deploy/k8s/base/` holds every workload; `overlays/dev` (1 replica, small resources) and `overlays/prod` (replicas ≥ 3, zone spread, HPA, PDB) patch it. Data stores run on operators/StatefulSets in the cluster (user choice). Secrets are referenced by name only, created by the external secret manager. The app gains what HA needs: Redis through Sentinel (`REDIS_SENTINELS`), several NATS servers, a tunable agent JWKS refresh, an ops CLI for mass revocation, and graceful shutdown of the metrics listener. `pnpm deploy:check` renders both overlays and validates them with kubeconform (CRD schemas from the datree catalog) and promtool (rule syntax + rule unit tests), all through pinned Docker images. Runbooks live in `docs/ops/runbooks/`; their rehearsals are automated in `test/chaos/runbooks.chaos-spec.ts`.

**Tech Stack:** Kustomize (`kubectl kustomize`, v5.7.1 bundled), CloudNativePG `postgresql.cnpg.io/v1`, Prometheus Operator `monitoring.coreos.com/v1`, `ghcr.io/yannh/kubeconform:v0.6.7`, `prom/prometheus:v3.5.0` (promtool), `mikefarah/yq:4.44.3`; ioredis Sentinel support (existing dependency), `@nats-io/transport-node` server lists. No new npm packages.

**Spec:** `../CORNAL_AUTH_SYSTEM_DESIGN.md` §1.3 (HA topology, key rotation, fail-open policy), §3.1 (roles), §0.2 (sizing); roadmap Phase 11 bullets 1, 2, 7 and "Done when … runbooks rehearsed once"; `docs/ops/metrics.md` (alert thresholds); `docs/ops/nfr-report.md` (open items).

## Global Constraints

- Roles and sizing (SD§0.2/§3.1): `auth-login` HPA on CPU 50 %, min 3, `UV_THREADPOOL_SIZE` = CPU limit; `auth-api` min 3; `auth-worker` 2 (jobs are idempotent and lock-free); gateway pods (Envoy + agent sidecar over a UDS `emptyDir`) min 3. Prod: `topologySpreadConstraints` over `topology.kubernetes.io/zone` (maxSkew 1, `DoNotSchedule`), PDB `minAvailable` 2 (worker 1), RollingUpdate `maxUnavailable: 0`, `maxSurge: 1`.
- Every container: non-root (`runAsNonRoot`, uid 1000 = `node`), `readOnlyRootFilesystem`, drop ALL capabilities, resource requests and limits, liveness `/health`, readiness `/health/ready` (agent `/livez` / `/readyz` on 9901), `preStop` sleep 5 s and `terminationGracePeriodSeconds: 30`.
- `/metrics` ports (9464 app, 9902 agent) are exposed only on headless `metrics` Service ports scraped by `ServiceMonitor`/`PodMonitor`; Envoy routes stay as in `deploy/envoy/envoy.yaml` (`/internal` never routed).
- Data stores: CloudNativePG `Cluster` with 3 instances, `minSyncReplicas: 1`, `maxSyncReplicas: 1`, one read-only service for `DATABASE_REPLICA_URL`; PgBouncer ×2 (transaction mode, `default_pool_size` such that 2 × pool = 40 server connections); Redis 1 primary + 2 replicas + 3 Sentinels; NATS 3-node cluster with JetStream (file storage, `AUDIT` stream replicas 3).
- Secrets referenced, never committed: `auth-secrets` (`JWT_SIGNING_KEYS`, `MFA_ENCRYPTION_KEYS`, `MFA_RECOVERY_CODE_KEY`, `PASSWORD_PEPPER`, `INTERNAL_API_TOKEN`, `GOOGLE_OIDC_CLIENT_SECRET`), `auth-db` (CNPG app user), `smtp`.
- Image tags pinned per overlay (`images:` in kustomization); no `latest`.
- Pinned tool images only (see Tech Stack); validation needs Docker and network for the first pull.

## Review Focus

1. A rolling deploy of `auth-login` under load must not drop in-flight logins: `maxUnavailable: 0`, readiness gate, `preStop` sleep before SIGTERM, Nest shutdown hooks closing the HTTP server and the metrics listener (Task 1 unit `the metrics listener closes with the app`).
2. Redis failover through Sentinel: the app and the agent reconnect to the new primary without restart (Task 2 int `a Sentinel-configured client reaches the primary named by the sentinels` with a sentinel container in a compose profile).
3. Routine JWT rotation must never reject a valid token: keys are published (second position) before they sign, and old keys stay published for the access TTL (Task 4 rehearsal asserts no 401 at any step).
4. Emergency rotation must stop tokens signed with the leaked key within one agent JWKS refresh (Task 4 rehearsal asserts 401 for the old kid after the refresh while refresh tokens keep users signed in).
5. Alert rules must actually fire on the conditions in `docs/ops/metrics.md` (Task 3 promtool rule tests for each alert).

---

### Task 1: App changes for HA operation

**Files:**
- Create: `src/shared/infrastructure/redis/redis-connection.ts` — `redisOptionsFrom(env: { REDIS_URL: string; REDIS_SENTINELS?: string; REDIS_SENTINEL_NAME?: string }): RedisOptions | string` (no Nest; shared by app and agent)
- Modify: `src/config/env.schema.ts` + `src/agent/agent-config.ts` — `REDIS_SENTINELS` (comma list `host:port`, optional), `REDIS_SENTINEL_NAME` (default `mymaster`), `NATS_URL` accepts a comma-separated list of `nats://` URLs; agent `AGENT_JWKS_REFRESH_MS` (default 300 000, min 1 000)
- Modify: `redis.module.ts`, `src/agent/agent.ts` (use `redisOptionsFrom`), `nats-client.ts` (`servers` = list), `jwks-cache.ts` (refresh interval injectable), `src/main.ts` (metrics listener closed by an `OnApplicationShutdown` provider instead of `process.once('SIGTERM')`)
- Create: `src/ops/revoke.ts` + `package.json` `"ops:revoke": "node dist/ops/revoke.js"` — standalone Nest context (worker role, relay on) running one of: `--user <id>` (RevokeUserTokensUseCase + RevokeAllSessionsUseCase reason `admin`), `--org <id>` (new `RevokeOrgTokensUseCase`: bump epoch + `org` revocation, reason `mass_revocation`), `--all-sessions` (every live session revoked in batches of 1 000, reason `admin`, one `user` revocation per affected user); prints counts; `--dry-run` counts only
- Create: `src/modules/organization/application/revoke-org-tokens.use-case.ts` (+ spec); export from `OrganizationCoreModule`
- Test: `redis-connection.spec.ts`, `env.schema.spec.ts`, `agent-config.spec.ts`, `jwks-cache.spec.ts` (interval honoured), `src/ops/revoke.spec.ts` (argument parsing), `test/integration/ops-revoke.int-spec.ts` (each mode against PG: sessions revoked, revocation rows written, counts), `metrics-server`/main shutdown unit
- [ ] **Step 1: Failing tests** — `redisOptionsFrom`: `URL only → the URL`; `sentinels → { sentinels: [{host,port}…], name, db, password from the URL }`; config: `NATS_URL list parses`, `a bad entry is rejected`, `AGENT_JWKS_REFRESH_MS < 1000 rejected`; jwks: `refreshes on the configured interval`; ops: `--user/--org/--all-sessions/--dry-run parse; two modes → usage error`; int: `--user revokes every session of the user and bumps token_version`, `--org bumps the epoch and writes an org revocation`, `--all-sessions revokes every live session once (rerun = 0)`.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** `pnpm test && pnpm test:int` → PASS.

### Task 2: Redis Sentinel locally (proof of failover handling)

**Files:**
- Modify: `docker-compose.yml` — profile `sentinel`: `redis-s1` (primary), `redis-s2` (replica), `sentinel` ×1 (`redis:7-alpine` with a generated sentinel.conf, quorum 1) on fixed ports
- Test: `test/integration/redis-sentinel.int-spec.ts` (skipped unless `TEST_SENTINEL=1`, documented): `a Sentinel-configured client reaches the primary named by the sentinels`; `after SENTINEL FAILOVER the client writes to the new primary within 10 s without being recreated`
- [ ] **Step 1:** failing int test (profile up). **Step 2:** fix whatever ioredis options are missing (e.g. `enableOfflineQueue`, `sentinelRetryStrategy`). **Step 3:** PASS with `docker compose --profile sentinel up -d --wait && TEST_SENTINEL=1 pnpm vitest run --project integration test/integration/redis-sentinel.int-spec.ts`.

### Task 3: Kustomize manifests, monitoring, validation

**Files:**
- Create `deploy/k8s/base/`:
  - `kustomization.yaml`, `namespace.yaml`, `config.yaml` (ConfigMap `auth-config`: non-secret env), `serviceaccount.yaml`
  - `auth-login.yaml`, `auth-api.yaml`, `auth-worker.yaml` (Deployments + Services; worker has no Service but a `metrics` headless Service), `migrate-job.yaml` (Job `auth-migrate`, `node dist/database/migrate.js`, run before each rollout — documented)
  - `gateway.yaml` (Deployment: Envoy + `authz-agent` sidecar, UDS `emptyDir`, ConfigMap from `envoy.yaml`), `envoy.yaml` (copy of `deploy/envoy/envoy.yaml` with Kubernetes service names: `/auth` → `auth-login`, `/iam` + `/.well-known` → `auth-api`, upstream service placeholder `app-upstream`)
  - `pgbouncer.yaml` (Deployment ×2, ConfigMap `pgbouncer.ini`/`userlist` from Secret), `postgres-cluster.yaml` (CNPG `Cluster` 3 instances, sync replica, `-rw`/`-ro` services used by URLs), `redis.yaml` (StatefulSet primary+replicas, Sentinel StatefulSet ×3), `nats.yaml` (StatefulSet ×3, cluster routes, JetStream file store, headless Service)
  - `monitoring.yaml` (ServiceMonitor for app roles, PodMonitor for the agent sidecar), `alerts.yaml` (PrometheusRule: every alert in `docs/ops/metrics.md`)
  - `pdb.yaml`, `hpa.yaml` (auth-login CPU 50 %)
- Create `deploy/k8s/overlays/dev/kustomization.yaml` (replicas 1, no HPA/PDB, small resources, images tag `dev`) and `overlays/prod/kustomization.yaml` (replicas, zone spread patch, resources per SD§0.2, image tags pinned)
- Create `deploy/k8s/tests/alerts.test.yaml` — promtool rule tests: one fires/does-not-fire pair per alert
- Create `scripts/deploy/check.mjs` + `"deploy:check": "node scripts/deploy/check.mjs"`: render both overlays (`kubectl kustomize`), validate with kubeconform (`-strict -summary`, CRD schema location `https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json`), extract the PrometheusRule `spec` with yq into a temp rules file, `promtool check rules` + `promtool test rules`; also asserts (node): every Deployment container has requests, limits, probes, non-root; prod Deployments have `maxUnavailable: 0` and a zone spread; no `:latest` image; no Secret with data in the render
- [ ] **Step 1:** write the alert rule tests and the node policy assertions first → `pnpm deploy:check` FAILS (nothing rendered).
- [ ] **Step 2:** write the manifests until `pnpm deploy:check` → both overlays valid, rule tests pass, policy assertions pass.

### Task 4: Runbooks and their rehearsals

**Files:**
- Create `docs/ops/runbooks/`: `jwt-key-rotation.md` (routine: generate → add second → wait ≥ one agent JWKS refresh (5 min) → promote → keep the old key ≥ access TTL + refresh period → remove; emergency: remove the leaked key at once, roll the gateway (agents reload JWKS), sessions survive via refresh, optional `ops:revoke --all-sessions` if refresh tokens may be exposed), `mass-revocation.md` (`ops:revoke` modes, expected propagation < 5 s, verification via `authz_decisions_total{result="deny"}` and audit rows), `redis-outage.md` (symptoms per metric, what degrades — logins refused, MFA/OIDC 503, rate limits per pod — Sentinel failover steps, recovery checks), `postgres-failover.md` (CNPG `kubectl cnpg promote`, PgBouncer reconnect, 503 budget, verification), `fail-open-policy.md` (decision record: `AGENT_FAIL_CLOSED_PREFIXES`, `AGENT_FEED_STALE_AFTER_MS`, what fails open, who approves, how to change, alert `authz_decisions_total{result="stale_open"}`)
- Each runbook ends with a "Rehearsal" section: date, environment, command, result
- Create `test/chaos/runbooks.chaos-spec.ts` (gateway profile; agent restarted with `AGENT_JWKS_REFRESH_MS=2000` through a compose override env var `GATEWAY_JWKS_REFRESH_MS`):
  - `routine rotation: no valid token is ever rejected` — app restarts through key sets `[k1]` → `[k1,k2]` → wait 2 refreshes → `[k2,k1]` → `[k2]` after the old token expired (short `ACCESS_TOKEN_TTL_SECONDS=60` for the rehearsal app); tokens checked through Envoy at every step
  - `emergency rotation: tokens of the leaked key are rejected after one refresh, refresh tokens keep sessions` — `[k1]` → `[k2]` + agent restart → old access token 401, `/auth/refresh` with the old refresh token → 200 with a `k2` token that passes Envoy
  - `mass revocation: ops:revoke --org rejects every org token through Envoy within 5 s` (runs `node dist/ops/revoke.js` as a child process)
  - Redis outage and PG failover rehearsals: reference `test/chaos/failure-modes.chaos-spec.ts` drills (app side); CNPG promotion is marked "not rehearsable locally" in its runbook with the steps to rehearse on staging
- Modify: roadmap Phase 11 (bullets 1, 2, 7 ticked; Done when: what is rehearsed and what needs staging), `docs/ops/nfr-report.md` (link runbooks), `CLAUDE.md` (`pnpm deploy:check`, `pnpm ops:revoke`), `.claude/rules/architecture.md` (deploy rules), `.env.example` (`REDIS_SENTINELS`, `REDIS_SENTINEL_NAME`, `AGENT_JWKS_REFRESH_MS`)
- [ ] **Step 1:** write the rehearsal spec → FAIL where the steps need code (ops CLI from Task 1 exists; compose env override missing).
- [ ] **Step 2:** wire the compose override; `pnpm build && pnpm test:chaos` → failure-modes 5/5 + runbooks 3/3; fill each runbook's Rehearsal section from the run.
- [ ] **Step 3:** Gate: `pnpm format && pnpm lint && pnpm exec tsc --noEmit && pnpm test && pnpm test:int && pnpm test:e2e && pnpm build && pnpm openapi:export && pnpm deploy:check && pnpm test:gateway && pnpm test:chaos` → green.
