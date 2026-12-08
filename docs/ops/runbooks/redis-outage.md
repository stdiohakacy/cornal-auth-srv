# Runbook — Redis outage

Topology: 3 Redis nodes (1 primary, 2 replicas) watched by 3 Sentinels (quorum 2). auth-srv and
the agents connect through the Sentinels (`REDIS_SENTINELS`) and follow a failover without a
restart.

## What degrades (by design)

| Function | While Redis is unreachable |
|---|---|
| Password login | **Refused (503)**: the per-account lockout counter fails closed (no unlimited guessing during an outage). Signed-in users are unaffected: refresh works. |
| MFA verify, Google sign-in | 503 + `Retry-After` (their short-lived state lives only in Redis) |
| Rate limits | Per pod, in memory, at half the limits (never fail-open) |
| Revocation propagation | Agents and the API guard reload the PostgreSQL snapshot every 2 s (< 5 s guarantee kept) |
| Token verification at the gateway | Unaffected |

## Symptoms

- Alert `AuthHighServiceUnavailableRate` on `auth-login`; `/health/ready` of auth pods reports `redis` down.
- `auth_domain_errors_total{code="COMMON.SERVICE_UNAVAILABLE"}` rises; `authz_revocation_lag_seconds` stays under 5 s.

## Steps

1. Check Sentinel's view: `kubectl -n cornal-auth exec redis-sentinel-0 -- redis-cli -p 26379 sentinel master mymaster`.
2. If the primary is down and no failover happened (quorum lost): bring Sentinels back first
   (`kubectl -n cornal-auth get pods -l app.kubernetes.io/name=redis-sentinel`).
3. Manual failover if needed: `kubectl -n cornal-auth exec redis-sentinel-0 -- redis-cli -p 26379 sentinel failover mymaster`.
4. Recovery check: login 200 again; `auth_login_failures_total` back to baseline; no restart of
   auth-srv or the gateway is needed.

## Rehearsal

| Date | Environment | How | Result |
|---|---|---|---|
| 2026-11-29 | Local compose | `pnpm test:chaos` › Redis down → login refused (lockout fails closed), refresh still works | Login 503, refresh 200; login 200 again 25 ms after Redis was healthy. |
| 2026-12-08 | Local compose `sentinel` profile | `TEST_SENTINEL=1 pnpm vitest run --project integration test/integration/redis-sentinel.int-spec.ts` | `SENTINEL FAILOVER` → the same client wrote to the new primary without being recreated (7 runs). |
