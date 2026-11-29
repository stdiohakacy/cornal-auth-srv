# Security test matrix

Every threat in the roadmap's Phase 11 security list, the defence that stops it, and the test that
proves it. Run: `pnpm test` (unit), `pnpm test:int`, `pnpm test:e2e`, `pnpm test:gateway`
(gateway profile). Update this table when a defence or a test changes.

| Threat | Defence | Test |
|---|---|---|
| Brute force (one account, many IPs) | Per-account lockout: the 5th failure in 15 min locks for 15 min (`IDENTITY_POLICY.lockout`, User aggregate) | `test/e2e/security.e2e-spec.ts` › brute force: the 5th wrong password locks the account; the right password then gets 423 |
| Brute force (one IP) | Rate limit per IP+email (5/min) before Argon2 | `test/e2e/security.e2e-spec.ts` › brute force from one IP: the per-IP+email limit answers 429 before any more guessing |
| Credential stuffing | Per-IP login limit (20/min); generic error; dummy hash for unknown emails; HIBP on register/change; global failure counter `auth_login_failures_total` drives the WAF CAPTCHA (SD§5) | `test/e2e/security.e2e-spec.ts` › credential stuffing: many emails from one IP hit the per-IP limit, and every failure is counted · `verify-credentials.use-case.spec.ts` › unknown email verifies against the dummy hash and returns InvalidCredentials |
| Account enumeration on register | Same 202 for new and existing emails, same Argon2 cost | `test/e2e/identity.e2e-spec.ts` (register flow) · `register-user.use-case.spec.ts` |
| Refresh-token replay | Rotation + reuse detection outside the 10 s grace window revokes the family | `test/e2e/session.e2e-spec.ts` › reusing an old refresh token revokes the session: the newest token fails too |
| TOTP replay | `last_used_step` anti-replay (atomic UPDATE) | `test/e2e/mfa-login.e2e-spec.ts` › a TOTP code logs in once · `test/integration/mfa-repositories.int-spec.ts` › consumes a step once / refuses an older step after a newer one |
| Recovery-code reuse | HMAC row consumed atomically | `test/e2e/mfa-login.e2e-spec.ts` › recovery code login works once |
| MFA challenge theft | Challenge bound to the device fingerprint, 5 attempts, 5 min | `test/e2e/mfa-login.e2e-spec.ts` › challenge from another user agent fails |
| Cross-tenant IDOR | `PermissionsGuard`: token `org` must equal the route `:orgId` on every org-scoped route | `test/e2e/security.e2e-spec.ts` › cross-tenant IDOR: an org A token on every org-scoped route of org B → 403 ACCESS.ORG_MISMATCH · `organizations.e2e-spec.ts` › switch to a foreign org → 403 ORG.NOT_MEMBER |
| `x-cornal-*` header spoofing | Envoy strips client `x-cornal-*` on every route; only the agent's verdict sets them | `test/gateway/envoy.gw-spec.ts` › strips client x-cornal-* headers |
| Bypassing the gateway to `/internal` | `/internal/*` never routed from the edge; shared-secret header | `test/gateway/envoy.gw-spec.ts` › never proxies /internal |
| OIDC login CSRF / state replay | state + nonce + PKCE, single use (GETDEL), bound to the `cornal_oidc` cookie | `test/e2e/google-oidc.e2e-spec.ts` › rejects a callback without the binding cookie, and the state is spent · replayed callback → STATE_INVALID |
| Account takeover through an unverified email (OIDC) | Auto-link only when both sides are verified | `test/e2e/google-oidc.e2e-spec.ts` › matching email, local unverified → ACCOUNT_EXISTS · matching email, Google unverified → ACCOUNT_EXISTS |
| Revoked token still accepted | Version-based revocation via Redis stream (< 5 s), snapshot fallback | `test/gateway/envoy.gw-spec.ts` › rejects a revoked device through Envoy within 5s · rejects a suspended member through Envoy within 5s with Redis stopped |
| Single-use email tokens replayed | `one_time_tokens` consumed atomically | `test/e2e/identity.e2e-spec.ts` › full verification flow, then reusing the token → 400 IDENTITY.INVALID_TOKEN |
