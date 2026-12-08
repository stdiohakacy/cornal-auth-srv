# Kubernetes deployment (Kustomize)

`base/` holds every workload; `overlays/dev` and `overlays/prod` patch it. Validate locally
(no cluster needed) with `pnpm deploy:check`: renders both overlays, checks Kubernetes and CRD
schemas (kubeconform), alert rules and their unit tests (promtool), the Envoy config, and the
policy (probes, resources, non-root, read-only root, rollout safety, zone spread, PDBs, pinned
images, no Secret data).

## Prerequisites in the cluster

| Component | Why |
|---|---|
| CloudNativePG operator | `Cluster` auth-db (3 instances, 1 synchronous standby) and `Pooler` (PgBouncer ×2, transaction mode) |
| Prometheus Operator | `ServiceMonitor`, `PodMonitor`, `PrometheusRule` |
| Nodes in 3 zones labelled `topology.kubernetes.io/zone` | prod spread constraints use `DoNotSchedule` |
| An ingress / load balancer in front of `Service/gateway` | the only public entry point |

## Secrets (created by the secret manager, never committed)

| Secret | Keys |
|---|---|
| `auth-secrets` | `JWT_SIGNING_KEYS`, `MFA_ENCRYPTION_KEYS`, `MFA_RECOVERY_CODE_KEY`, `PASSWORD_PEPPER`, `INTERNAL_API_TOKEN`, `SMTP_URL`, optional `GOOGLE_OIDC_CLIENT_ID` + `GOOGLE_OIDC_CLIENT_SECRET` |
| `auth-db-app` | `username`, `password` (CNPG bootstrap secret; use a URL-safe password: it is embedded in connection URLs) |
| `redis-auth` | `password` (URL-safe) |

## Rollout

```bash
kubectl -n cornal-auth delete job auth-migrate --ignore-not-found
kubectl apply -k deploy/k8s/overlays/prod
kubectl -n cornal-auth wait --for=condition=complete job/auth-migrate --timeout=5m
kubectl -n cornal-auth rollout status deploy/auth-login deploy/auth-api deploy/auth-worker deploy/gateway
```

Runbooks: `docs/ops/runbooks/`. Metrics and alerts: `docs/ops/metrics.md`.
