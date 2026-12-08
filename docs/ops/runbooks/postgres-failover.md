# Runbook — PostgreSQL failover

Topology: CloudNativePG `Cluster` auth-db (1 primary, 2 standbys, 1 synchronous: no committed
transaction is lost), PgBouncer ×2 (`Pooler` auth-db-pooler-rw), read-only service auth-db-ro.
Budget (SD§1.3): failover 30–60 s inside the 99.99 % downtime budget.

## What the app does during a failover

Requests that need the database answer **503 + `Retry-After: 1`** within ~2 s
(`DB_CONNECT_TIMEOUT_MS`), never hang or 500; clients retry with backoff. Token verification at
the gateway is unaffected. When the new primary is up, auth-srv reconnects without a restart.

## Automatic failover (normal case)

The operator promotes the synchronous standby on primary loss. Check:
`kubectl cnpg status auth-db -n cornal-auth` (current primary, sync standby, lag).

## Manual switchover (maintenance) / forced promotion

1. `kubectl cnpg promote auth-db <instance> -n cornal-auth` (choose the synchronous standby).
2. The `-rw` service and the Pooler follow the new primary; watch
   `kubectl -n cornal-auth logs deploy/auth-db-pooler-rw` for reconnects.
3. Verify: `/health/ready` green on auth pods; `AuthOutboxGaugesUnavailable` clears; login 200.

## After

- Rebuild the failed instance (the operator does it once the node is back).
- Check `audit_logs_default` (alert from the partition job) and outbox dead letters.

## Rehearsal

| Date | Environment | How | Result |
|---|---|---|---|
| 2026-11-29 | Local compose (single PostgreSQL) | `pnpm test:chaos` › PG down → login answers 503 fast; tokens still pass Envoy; recovery without restart | **App side rehearsed:** 503 + Retry-After in 5 ms, Envoy still 200, login 200 again 42 ms after PostgreSQL was healthy. |
| — | Staging with CloudNativePG | `kubectl cnpg promote` during a k6 login run (`bench/k6/login.js` against staging) | **Not rehearsed yet** — needs a cluster with the operator. Record the 503 window and the time to the first 200 here. |
