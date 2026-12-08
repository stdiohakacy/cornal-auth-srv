@AGENTS.md
@.claude/rules/architecture.md

# cornal-auth-srv

Auth service của hệ thống microservices cornal.

## Stack
- NestJS 12 (ESM), TypeScript strict (`noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `exactOptionalPropertyTypes`)
- Test: Vitest (projects: unit · integration · e2e) · Lint: oxlint (type-aware) · Format: Prettier
- Hạ tầng local: PostgreSQL 17, PgBouncer, Redis 7, NATS JetStream (`docker-compose.yml`)
- Package manager: pnpm (`minimumReleaseAge` 14 ngày trong `pnpm-workspace.yaml`)

## Lệnh
- Hạ tầng: `docker compose up -d --wait` · Dev: `pnpm start:dev` (cổng `PORT`, mặc định 3000)
- Build: `pnpm build` · Lint: `pnpm lint` · Format: `pnpm format`
- Test: `pnpm test` (unit, không cần hạ tầng) · `pnpm test:int` · `pnpm test:e2e` · `pnpm test:all`
- `test:int` / `test:e2e` cần `docker compose up -d --wait` (cả NATS JetStream: test audit dùng stream riêng `AUDIT_TEST_*`, e2e purge stream `AUDIT`) (Mailpit xem email dev: http://localhost:8025); global setup tự tạo DB `cornal_auth_<project>` và chạy migration
- Migration: `pnpm build && pnpm db:migrate` (`pnpm db:revert` lùi 1 bước); luôn chạy qua `DATABASE_DIRECT_URL`, không qua PgBouncer
- OpenAPI: `OPENAPI_ENABLED=true` → Swagger UI `/docs`, JSON `/docs/openapi.json` (tắt mặc định, không bật ở production) · `pnpm build && pnpm openapi:export` ghi `openapi/{login,api}.json` (không cần DB)
- authz-agent: `pnpm build && pnpm agent:start` (`dist/agent/main.js`, không Nest/DB; cần `AUTH_API_URL`, `INTERNAL_API_TOKEN`, `REDIS_URL`; probe `:9901/readyz`; chỉ nạp file env qua `AGENT_ENV_FILE`)
- Gateway: `docker compose --profile gateway up -d --build --wait` (Envoy :8080 → authz-agent qua UDS → echo; auth-srv chạy trên host :3901) · `pnpm build && pnpm test:gateway` · `pnpm bench:agent` (k6 10k RPS, cần profile gateway + bench)
- Metrics: auth-srv `GET /metrics` trên `METRICS_PORT` (mặc định 9464, `0` = tắt) · agent trên `AGENT_METRICS_PORT` (9902) · danh mục `docs/ops/metrics.md` · ma trận test bảo mật `docs/security-test-matrix.md`
- Tải: `pnpm build && pnpm bench:auth` (login 150 RPS + refresh 250 RPS, DB riêng `cornal_auth_bench`, cần profile gateway) · Chaos: `pnpm test:chaos` (cần profile gateway; dừng/bật lại postgres, redis, nats — chạy riêng, không nằm trong `test:all`) · báo cáo `docs/ops/nfr-report.md`
- K8s: `deploy/k8s/` (Kustomize base + overlays dev/prod) · `pnpm deploy:check` (render + kubeconform + promtool + envoy validate + policy; cần Docker) · runbook `docs/ops/runbooks/` · thu hồi hàng loạt `pnpm build && pnpm ops:revoke -- --user|--org <uuid>|--all-sessions [--dry-run]`
- Redis Sentinel local: `docker compose --profile sentinel up -d --wait` rồi `TEST_SENTINEL=1 pnpm vitest run --project integration test/integration/redis-sentinel.int-spec.ts`
- Node 24 (`.nvmrc`); env mẫu ở `.env.example` (`main.ts` tự nạp `.env` nếu có)

## Quy ước
- ESM: import tương đối phải có đuôi `.js`; dùng `import.meta.dirname`, không dùng `__dirname`.
- Import ra khỏi thư mục cha (`../../` trở lên) trong `src/` dùng alias `#src/...` (package.json `imports`, condition `source` cho tsc/vitest); trong cùng module giữ `./`, `../`. `test/` vẫn dùng đường dẫn tương đối (globalSetup của vitest không nhận condition).
- `APP_ROLE` = `login` | `api` | `worker`; module được ghép theo role trong `AppModule.forRole()`.
- Ghi DB chỉ trong `uow.run()` (`UNIT_OF_WORK`); domain event được ghi vào outbox trong cùng transaction
- Config chỉ đọc qua `APP_CONFIG` (đã parse bằng Zod), không đọc `process.env` trong code.
- Mock bằng `vi.fn()`, không dùng `jest.fn()`.
- Ưu tiên package first-party `@nestjs/*` (xem AGENTS.md) trước khi thêm thư viện ngoài.
- Không dùng `any`; không để code comment-out.
- Kế hoạch triển khai: `docs/superpowers/plans/` (roadmap + plan từng phase).
