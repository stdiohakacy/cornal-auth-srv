# Decision record — gateway fail-open policy

**Status:** proposed default in force, **awaiting product/security approval** (roadmap "Approval
of the fail-open policy").

## Context

The authz-agent verifies tokens locally and applies revocations from a feed (Redis stream, with a
PostgreSQL snapshot fallback through auth-api). If **both** sources are unreachable for longer
than `AGENT_FEED_STALE_AFTER_MS` (30 s), the agent can no longer promise that a revocation reaches
it within 5 s (SD§1.3).

## Decision (current configuration)

| Routes | Behaviour when the feed is stale | Setting |
|---|---|---|
| Prefixes in `AGENT_FAIL_CLOSED_PREFIXES` (default `/admin,/finance`) | **Fail-closed**: 503 + `Retry-After` | agent env |
| Everything else | **Fail-open**: a valid, unexpired token is accepted; a warning is logged every 10 s and `authz_decisions_total{result="stale_open"}` increments | — |

Signature, expiry, issuer and audience are always checked; only the revocation check is skipped.
Exposure is bounded by the access-token lifetime (10 min).

## Consequences

- A user revoked during a double outage (Redis **and** auth-api down for > 30 s) may keep access
  to fail-open routes until their access token expires (≤ 10 min).
- Fail-closed routes become unavailable during such an outage.

## Operating it

- Alerts: `AuthzRevocationFeedStale` (stale > 30 s) and `AuthzFailingOpen` (any fail-open
  decision) — both critical.
- To change the list: edit `AGENT_FAIL_CLOSED_PREFIXES` in `deploy/k8s/base/gateway.yaml`, roll
  the gateway. Adding `/` makes everything fail-closed.
- Behaviour is tested in `test/integration/authz-agent.int-spec.ts` › turns not ready and fails
  closed on /admin once both sources are down.

## Approval

| Role | Name | Date | Decision |
|---|---|---|---|
| Product owner | | | |
| Security | | | |

## Rehearsal

| Date | Environment | How | Result |
|---|---|---|---|
| 2026-12-08 | Local (in-process agent, both sources down) | `pnpm test:int` › authz-agent › turns not ready and fails closed on /admin once both sources are down | `/admin` 503, other routes keep serving, readiness turns not ready. |
