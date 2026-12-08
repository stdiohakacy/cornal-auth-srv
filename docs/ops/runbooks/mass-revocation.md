# Runbook — mass revocation

When to use: a compromised account, a compromised organization admin, a leaked refresh-token
store, or a signing-key leak (see `jwt-key-rotation.md`). Revocations are version-based and reach
every gateway agent through the Redis stream in well under 5 s (fallback: the agent reloads the
PostgreSQL snapshot every 2 s while Redis is down).

## Commands

Run from a pod or job with the production environment (DB, Redis), e.g.
`kubectl -n cornal-auth exec deploy/auth-worker -- node dist/ops/revoke.js <mode>`.
Always start with `--dry-run`, which only counts.

| Mode | Effect |
|---|---|
| `--user <uuid>` | Revokes every session of the user (refresh tokens dead) and bumps `token_version` (every access token dead). The user must sign in again. |
| `--org <uuid>` | Bumps the organization's authz epoch: every token scoped to it goes stale; holders refresh and are re-checked against current memberships and roles. |
| `--all-sessions` | Revokes every live session (mass logout). Batches of 1 000 users; safe to rerun (a rerun finds nothing). |

The command prints `{"sessions":…,"users":…,"orgs":…,"dryRun":…}`. It writes through the same
use cases as the API (each change commits with its revocation and outbox rows); the fleet's
workers fan the revocations out — the command itself never relays.

## Verify

- `authz_decisions_total{result="deny"}` jumps, then the affected clients refresh (or sign in).
- `auth_revocation_lag_seconds` / `authz_revocation_lag_seconds` p99 stay under 5 s.
- Audit rows `session.revoked` (and `organization.*` for an org) appear in `audit_logs`.

## Rehearsal

| Date | Environment | How | Result |
|---|---|---|---|
| 2026-12-08 | Local compose gateway stack, CLI from `dist/` against the test database | `pnpm build && pnpm test:chaos` › mass revocation: ops:revoke --org rejects every org token through Envoy within 5 s | Org-scoped token rejected through Envoy **631 ms** after starting the CLI (10 ms after it returned). `--user` and `--all-sessions` are covered by `test/e2e/ops-revoke.e2e-spec.ts`. |
