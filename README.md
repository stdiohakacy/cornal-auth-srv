# cornal-auth-srv

Auth service của hệ thống microservices **cornal**: đăng ký / đăng nhập, phiên (JWT + refresh token), MFA (TOTP), đăng nhập Google (OIDC), tổ chức & phân quyền, thu hồi phiên, audit log. Kèm **authz-agent** chạy sau Envoy (`ext_authz`) để xác thực request ở gateway.

## Stack

- NestJS 12 (ESM), TypeScript strict, Node 24 (`.nvmrc`), pnpm
- PostgreSQL 17 (qua PgBouncer), Redis 7 (hỗ trợ Sentinel), NATS JetStream
- TypeORM, outbox (`@nestjs/outbox`), `jose` (JWT/JWKS), Zod (config), Pino (log), Prometheus (metrics)
- Vitest (unit · integration · e2e · gateway · chaos), oxlint (type-aware), Prettier, k6

## Kiến trúc

Một image, ba role chọn bằng `APP_ROLE` (module ghép trong `AppModule.forRole()`), để lỗi ở endpoint quản trị không kéo sập fleet login:

| Role     | Phục vụ                                                                                              |
| -------- | ---------------------------------------------------------------------------------------------------- |
| `login`  | `/auth/*` (register, login, refresh, logout, MFA verify, quên/đặt lại mật khẩu), Google OIDC, JWKS   |
| `api`    | `/iam/*` (tài khoản, phiên, MFA, tổ chức, thành viên, lời mời, role, audit), `/internal/revocations` |
| `worker` | Job định kỳ (partition audit, dọn revocation), outbox relay, ghi audit từ JetStream                  |

Module nghiệp vụ trong `src/modules/` (mỗi module chia `domain` / `application` / `infrastructure` / `presentation`):

`identity` · `session` · `mfa` · `federation` · `organization` · `access-control` · `revocation` · `audit`

Thư mục khác trong `src/`: `agent/` (authz-agent, không dùng Nest/DB), `ops/` (CLI thu hồi hàng loạt), `database/` (migration), `openapi/`, `sdk/`, `contracts/`, `health/`, `config/`, `shared/`.

## Bắt đầu

```bash
pnpm install
cp .env.example .env              # giá trị khớp docker-compose.yml
pnpm keys:generate >> .env        # tùy chọn: khóa ký JWT ổn định (không có thì dùng khóa tạm)
docker compose up -d --wait       # postgres, pgbouncer, redis, nats, mailpit
pnpm build && pnpm db:migrate     # migration chạy qua DATABASE_DIRECT_URL
pnpm start:dev                    # http://localhost:3000 (role theo APP_ROLE)
```

- Email dev: Mailpit http://localhost:8025
- Swagger UI: `OPENAPI_ENABLED=true` → `/docs`, JSON `/docs/openapi.json` (không bật ở production)
- Health: `/health`, `/health/ready` · Metrics: `GET /metrics` trên `METRICS_PORT` (mặc định 9464, `0` = tắt)
- Biến môi trường: xem chú thích trong `.env.example`. Production bắt buộc `JWT_SIGNING_KEYS`, `MFA_ENCRYPTION_KEYS`, `MFA_RECOVERY_CODE_KEY` từ secret manager.

## Lệnh

| Lệnh                            | Mô tả                                                                                     |
| ------------------------------- | ----------------------------------------------------------------------------------------- |
| `pnpm start:dev` / `start:prod` | Chạy dev (watch) / chạy `dist/main`                                                       |
| `pnpm build`                    | Build ra `dist/`                                                                          |
| `pnpm lint` / `pnpm format`     | oxlint type-aware / Prettier                                                              |
| `pnpm db:migrate` / `db:revert` | Chạy migration / lùi 1 bước (cần `pnpm build` trước)                                      |
| `pnpm keys:generate`            | Sinh `JWT_SIGNING_KEYS`                                                                   |
| `pnpm openapi:export`           | Ghi `openapi/login.json`, `openapi/api.json` (không cần DB)                               |
| `pnpm agent:start`              | Chạy authz-agent (`dist/agent/main.js`)                                                   |
| `pnpm ops:revoke -- <target>`   | Thu hồi hàng loạt: `--user <uuid>` \| `--org <uuid>` \| `--all-sessions` \| `[--dry-run]` |
| `pnpm deploy:check`             | Render Kustomize + kubeconform + promtool + envoy validate (cần Docker)                   |

## Test

| Lệnh                | Phạm vi                                                                            |
| ------------------- | ---------------------------------------------------------------------------------- |
| `pnpm test`         | Unit, không cần hạ tầng                                                            |
| `pnpm test:int`     | Integration, cần `docker compose up -d --wait`                                     |
| `pnpm test:e2e`     | E2E, cần `docker compose up -d --wait`                                             |
| `pnpm test:gateway` | Envoy + authz-agent, cần profile `gateway` và `pnpm build`                         |
| `pnpm test:all`     | unit + integration + e2e + gateway                                                 |
| `pnpm test:chaos`   | Dừng/bật lại postgres, redis, nats (profile `gateway`; không nằm trong `test:all`) |
| `pnpm test:cov`     | Coverage                                                                           |

Global setup của integration/e2e tự tạo DB `cornal_auth_<project>` và chạy migration.

## Gateway & authz-agent

```bash
docker compose --profile gateway up -d --build --wait
```

Envoy `:8080` → authz-agent qua Unix socket → upstream echo; auth-srv chạy trên host `:3901`. Agent cần `AUTH_API_URL`, `INTERNAL_API_TOKEN`, `REDIS_URL`; probe `:9901/readyz`, metrics `AGENT_METRICS_PORT` (9902); chỉ nạp file env qua `AGENT_ENV_FILE`.

Benchmark (cần thêm profile `bench`):

- `pnpm bench:agent` — k6 10k RPS qua gateway
- `pnpm build && pnpm bench:auth` — login 150 RPS + refresh 250 RPS trên DB riêng `cornal_auth_bench`

Redis Sentinel local: `docker compose --profile sentinel up -d --wait`, rồi `TEST_SENTINEL=1 pnpm vitest run --project integration test/integration/redis-sentinel.int-spec.ts`.

## Triển khai

- Docker: `Dockerfile` (một image cho mọi role)
- Kubernetes: `deploy/k8s/` (Kustomize base + overlays `dev` / `prod`), xem `deploy/k8s/README.md`
- Envoy: `deploy/envoy/envoy.yaml`

## Tài liệu

- Metrics: `docs/ops/metrics.md`
- Báo cáo NFR (tải, chaos): `docs/ops/nfr-report.md`
- Runbook: `docs/ops/runbooks/` — xoay khóa JWT, thu hồi hàng loạt, failover Postgres, sự cố Redis, chính sách fail-open
- Ma trận test bảo mật: `docs/security-test-matrix.md`
- OpenAPI: `openapi/`
- Roadmap & plan từng phase: `docs/superpowers/plans/`
- Quy ước code: `CLAUDE.md`, `AGENTS.md`

## License

UNLICENSED — private.
