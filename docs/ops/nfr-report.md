# NFR report

Measured on **2026-11-29** (Phase 11b). Raw outputs: `bench/results/` (git-ignored; regenerate with the
commands below). Targets come from `../CORNAL_AUTH_SYSTEM_DESIGN.md` §0.2, §1.1 and §1.3.

## Machine

| | |
|---|---|
| Host | Apple M1 Pro, 10 cores, 32 GB RAM, macOS |
| Docker Desktop VM | 10 vCPU, 7.7 GB |
| Runtime | Node `v24.16.0`, PostgreSQL 17, Redis 7, NATS 2 (JetStream), Envoy v1.39.6, k6 `grafana/k6:2.3.0` |
| Topology | Everything on one machine: k6, Envoy, the authz-agent (2 workers), auth-srv (1 process) and the databases share the CPUs. Production splits them; numbers here are a floor, not a forecast. |

## Throughput and latency

| NFR | Target | Measured | Verdict | How |
|---|---|---|---|---|
| Verify, agent alone | 10k RPS, p99 < 30 ms | 9 952 req/s, p50 0.46 ms, p95 1.69 ms, **p99 9.23 ms**, 0 % errors | ✅ met | `pnpm bench:agent` (`agent.js`) |
| Verify through Envoy | 10k RPS, p99 < 30 ms | 9 985 req/s, p95 4.57 ms, **p99 16.61 ms**, 0.16 % 503 (`ext_authz` over 50 ms while every component shares the VM) | ✅ latency met; ⚠️ 0.16 % shed, as in SD§1.4 | `pnpm bench:agent` (`envoy.js`) |
| Login burst (Argon2id m=19456 t=2) | 150 RPS, p99 < 300 ms | 149.9 req/s for 60 s, p50 25.8 ms, p95 29.9 ms, **p99 38.8 ms**, 0 errors, 0 × 503, event-loop p99 11 ms | ✅ met (1 process, `UV_THREADPOOL_SIZE=10`) | `pnpm bench:auth` (`login.js`) |
| Refresh | 250 RPS | 250 req/s for 60 s, p50 3.4 ms, p95 6.0 ms, **p99 9.7 ms**, 0 errors | ✅ met | `pnpm bench:auth` (`refresh.js`) |
| Revocation, stream path | < 5 s end to end | **19 ms** from the revoke request to the agent answering 401 `token_stale` | ✅ met | `pnpm test:gateway` › rejects a revoked device through Envoy within 5s |
| Revocation, Redis stopped (snapshot fallback) | < 5 s | **1.95 s** | ✅ met | `pnpm test:gateway` › rejects a suspended member through Envoy within 5s with Redis stopped |

Login reading: SD§0.2 sized `auth-login` at 12 vCPU for 150 RPS (one hash ≈ 35 ms/vCPU). On this
laptop one process held 150 RPS with p99 under 40 ms, i.e. the hash cost (~25 ms) dominates and the
gate never queued (0 × 503). The production sizing in §0.2 keeps its 2× headroom for x86 vCPUs.

## Failure modes (SD§1.3)

`pnpm test:chaos` (gateway profile up). Times are measured from the service being healthy again
(compose healthcheck) to the first successful request.

| Failure | SD expectation | Observed | Verdict |
|---|---|---|---|
| auth-srv (login + api) down | Valid tokens keep working; no login/refresh | Valid token 200 through Envoy for the whole 15 s outage; `/auth/login` through Envoy 5xx; after restart (same key) 200 at once (3 ms) | ✅ |
| PostgreSQL primary down | Writes fail; clients retry; failover 30–60 s | **Before 11b: login answered 500.** Now 503 + `Retry-After: 1` in 5 ms; tokens still pass Envoy; login 200 again 42 ms after PG is healthy, no app restart | ✅ after fix (see below) |
| Redis down | Rate limit degrades per pod; revocation stream stops; OAuth/MFA challenges unavailable | Login **503** (the lockout counter fails closed by design), refresh 200, MFA/OIDC 503 (11a); login back 25 ms after Redis is healthy | ✅ as designed — see availability cost |
| Worker down | Outbox keeps the backlog, nothing lost | Registration commits its outbox message with no worker; a worker started later sends the verification email in 16 ms | ✅ |
| NATS down | Audit delayed, not lost | Failed login answered 401 normally; the `audit.*` message retried (attempts > 0); after NATS returned the row landed in 225 ms, exactly one row | ✅ |
| Agent down / a worker dies | 503 fail-closed / other workers serve | Covered by `pnpm test:gateway` › denies with 503 when the agent is down · keeps serving when an agent worker dies | ✅ |

### Fixed by these drills

- **PostgreSQL outage → 500.** A stopped database surfaces as `QueryFailedError` `57P01`, then
  "Connection terminated unexpectedly", then `ECONNREFUSED`. `isDatabaseUnavailable()` now maps these
  to 503 + `Retry-After: 1`, and `DB_CONNECT_TIMEOUT_MS` (2 s) bounds connection attempts to an
  unreachable host (pg's default waits forever).
- **`pnpm bench:agent` broken by 11a** (port 9902 taken twice). The bench agent moved to 9904/9905.

### Availability costs to accept (or change)

- **Redis down ⇒ nobody can log in.** The per-account lockout counter lives in Redis and fails closed
  (an attacker must not get unlimited guesses during an outage). Refresh keeps existing sessions
  alive, so already signed-in users are unaffected. Alternative if this is unacceptable: fall back to
  a per-pod in-memory failure counter with a lower threshold (decision for the product owner).
- **PG failover itself is not exercised locally.** Compose runs one PostgreSQL; the drill proves the
  app side (fast 503, reconnect without restart). Promotion of the sync standby (Patroni / RDS
  Multi-AZ) and its 30–60 s budget belong to the 11c runbook and its rehearsal.
- **99.99 % availability** cannot be measured on one machine; it follows from the topology (3 AZ,
  PDB, `maxUnavailable=0`, HA data stores) defined in 11c.

## Runbooks

See `docs/ops/runbooks/` (rehearsal tables inside each). Open after 11c: CloudNativePG promotion on staging; fail-open policy sign-off.

## Reproduce

```bash
docker compose up -d --wait
docker compose --profile gateway up -d --build --wait
pnpm build
pnpm bench:agent      # verify: agent + Envoy (k6, 10k RPS)
pnpm bench:auth       # login 150 RPS + refresh 250 RPS (throwaway DB cornal_auth_bench)
pnpm test:gateway     # revocation timings → bench/results/chaos.json
pnpm test:chaos       # SD§1.3 drills (stops postgres/redis/nats; restarts them)
```
