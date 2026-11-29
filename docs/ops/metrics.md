# Metrics catalog

Prometheus text format. **auth-srv**: `GET /metrics` on `METRICS_PORT` (default 9464, `0` = off).
**authz-agent**: `GET /metrics` on `AGENT_METRICS_PORT` (default 9902); with `AGENT_WORKERS > 1`
the cluster primary answers with the sum over workers. Neither port is routed by the gateway.
Both also export the `prom-client` default metrics (`nodejs_eventloop_lag_*`, heap, GC, handles).

## auth-srv

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `http_requests_total` | counter | `method`, `route` (template or `unmatched`), `status` | Every HTTP response |
| `http_request_duration_seconds` | histogram | `method`, `route` | Response latency |
| `auth_domain_errors_total` | counter | `code` | Domain-error responses by stable code |
| `auth_domain_events_total` | counter | `type` | Events written to the outbox (published or audited) |
| `auth_login_failures_total` | counter | `reason` (`invalid_credentials`, `account_locked`, `mfa_invalid_code`, `federated`) | Failed logins |
| `auth_hash_admission_in_flight` / `_queued` | gauge | – | Argon2 jobs running / waiting (`HashAdmissionGate`) |
| `auth_revocation_feed_stale_seconds` | gauge | – | How long this process may have missed revocations (`+Inf` before the first sync) |
| `auth_revocation_lag_seconds` | histogram | – | Commit → applied delay of revocations |
| `auth_outbox_pending_messages` / `auth_outbox_dead_letters` | gauge | – | Worker role only; `-1` = database unreachable |
| `audit_rows_written_total` / `audit_batch_failures_total` | counter | – | Worker role: audit writer progress / failed batches |

## authz-agent

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `authz_decisions_total` | counter | `result` (`allow`, `deny`, `stale_open`, `stale_closed`, `error`) | ext_authz answers |
| `authz_check_duration_seconds` | histogram | – | Time per check (Envoy gives up at 50 ms) |
| `authz_feed_stale_seconds` | gauge (max over workers) | – | Revocation feed staleness |
| `authz_revocation_lag_seconds` | histogram | – | Commit → applied delay in the agent |
| `authz_jwks_loaded` | gauge (min over workers) | – | 1 once keys are cached |

## Derived signals and suggested alerts

| Signal | Expression (PromQL sketch) | Suggested alert |
|---|---|---|
| Event-loop delay | `nodejs_eventloop_lag_p99_seconds` | > 0.1 for 5 min |
| 503 rate | `sum(rate(http_requests_total{status="503"}[5m])) / sum(rate(http_requests_total[5m]))` | > 1 % for 5 min (login pods: Argon2 saturation → scale out) |
| Refresh 409 rate | `rate(auth_domain_errors_total{code="SESSION.REFRESH_CONFLICT"}[5m])` | 3× the 7-day baseline (client bug: tabs racing) |
| Refresh-token reuse | `rate(auth_domain_events_total{type="session.refresh_reuse_detected"}[5m])` | any sustained increase (token theft) |
| Credential stuffing → WAF CAPTCHA | `sum(rate(auth_login_failures_total[5m]))` | > 10× baseline: turn the CAPTCHA rule on at the WAF |
| Revocation guarantee (< 5 s) | `histogram_quantile(0.99, rate(authz_revocation_lag_seconds_bucket[5m]))`, `authz_feed_stale_seconds` | p99 > 5 s, or stale > 30 s (fail-open window) |
| Agent fail-open | `rate(authz_decisions_total{result="stale_open"}[5m])` | > 0 |
| Outbox backlog | `auth_outbox_pending_messages` | > 1 000 for 10 min |
| Dead letters | `auth_outbox_dead_letters` | > 0 |
| Audit pipeline | `rate(audit_batch_failures_total[5m])` | > 0 for 10 min |
