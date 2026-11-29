# Phase 9 — Google OIDC & Account Linking Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Sign in with Google (Authorization Code + PKCE + state + nonce) and link/unlink Google to an existing account under the SD§3.5 safety rules.

**Architecture:** A new `federation` module owns the `identities` table (already in migration 0001), the Redis OIDC state store and the Google adapter (`fetch` + `jose.createRemoteJWKSet`). It never touches `users` or `sessions`: it calls identity façades (find, register federated user, notify) and a new session façade (`StartAuthenticatedSessionUseCase`) that either issues tokens or opens an MFA challenge, the same branch password login takes. The browser flow is web-only: the callback sets the refresh cookie and redirects to the frontend.

**Tech Stack:** NestJS 12 ESM, TypeORM/PostgreSQL, ioredis, `jose` (already a dependency), node:crypto, Vitest, supertest. No new packages.

**Spec:** `../CORNAL_AUTH_SYSTEM_DESIGN.md` §3.5 (Google OIDC + linking rules 1–4), roadmap `docs/superpowers/plans/2026-11-26-cornal-auth-roadmap.md` Phase 9.

## Global Constraints

- No new dependencies; Google is reached with global `fetch` and `jose` (`createRemoteJWKSet`, `jwtVerify`). Forbidden: passport*, openid-client is not needed.
- State + nonce + PKCE verifier live in Redis for **10 minutes**, single use, bound to a browser cookie.
- `id_token` checks: `iss` ∈ {`https://accounts.google.com`, `accounts.google.com`}, `aud` = client id, `nonce` = stored nonce, `exp` (jose), alg from JWKS (RS256).
- Linking rules (SD§3.5): (1) known `(google, sub)` → that user; (2) email matches a local user and **both** `email_verified=true` and `users.email_verified_at IS NOT NULL` → auto-link + notification email; (3) match with either side unverified → no link, user must sign in and link from settings with step-up; (4) unlink only if another login method remains.
- Users with a confirmed TOTP factor still get the MFA challenge after Google (local second factor is not skipped).
- Layering rules of `.claude/rules/architecture.md` apply (no Nest/typeorm in domain/application, `#src/` for `../../`, every write in `uow.run()`, config only via `APP_CONFIG`, policy in `federation-policy.ts`).
- `/auth/*` is already public in `deploy/envoy/envoy.yaml`; `/iam/*` already goes through ext_authz. No gateway change.

## Decisions taken in this plan (review these)

1. **`amr` for Google = `['fed']`** (not in RFC 8176; same value Entra ID uses). Google + TOTP → `['fed','otp','mfa']`; Google + recovery → `['fed','mfa']`.
2. **Web only.** The callback sets `cornal_rt` and 302s to `OIDC_RESULT_URL`; tokens are never put in a URL. An MFA challenge id goes in the URL **fragment** (`#mfaChallenge=<id>`), so it never reaches server logs; the frontend then calls the existing `POST /auth/mfa/verify` (web fingerprint matches). Mobile (app links / custom scheme) is out of scope.
3. **Step-up for linking = recent sign-in**: the access token's `auth_time` must be within 10 minutes (`FEDERATION_POLICY.linkMaxAuthAgeMs`), else 403 `FEDERATION.REAUTH_REQUIRED`. No password/code in the body.
4. **Google email unverified (or absent) and no existing identity → refuse** with `FEDERATION.EMAIL_UNVERIFIED`; no unverified social-only users are created.
5. **New Google-only user**: `passwordHash = null`, `emailVerifiedAt = now`, event `identity.user.registered_federated` (no topic yet, so no verification email; Phase 10 maps it to audit).
6. **One Google identity per user**; linking a second → 409 `FEDERATION.ALREADY_LINKED`.
7. **Notification email `login-method-linked`** on every link (auto and manual), sent by identity's email consumer from topic `federation.identity.linked`. Unlink emits `federation.identity.unlinked` (no topic until P10).
8. `GOOGLE_OIDC_CLIENT_ID` unset ⇒ every federation route answers 404 `FEDERATION.PROVIDER_DISABLED` (the feature is opt-in; nothing breaks for deployments without Google).

## Review Focus

1. Callback with no `cornal_oidc` cookie or a cookie from another browser → redirect `?error=FEDERATION.STATE_INVALID`, nothing created (Task 6 e2e `rejects a callback without the binding cookie`).
2. Replaying a callback URL (same `state`) → `STATE_INVALID`; the state is consumed by the first use even if it failed later (Task 4 int `consume is single use`, Task 6 e2e `replayed callback`).
3. User denies consent (`?error=access_denied&state=…`) → state consumed, redirect `?error=FEDERATION.AUTHENTICATION_FAILED`, no exchange call (Task 5 unit `provider error param`).
4. Email case mismatch (`Alice@Example.com` from Google vs local `alice@example.com`) still matches rule 2/3 through the `Email` value object (Task 5 unit `matches email case-insensitively`).
5. Two concurrent callbacks for the same new Google account: the second hits `identities_provider_subject_uq` / `users` email unique. Expected: no 500 loop, one wins; the loser is redirected with `AUTHENTICATION_FAILED`. Covered by catching the unique violation in the repository as `ExternalIdentityTakenError` (Task 3 int `duplicate subject throws ExternalIdentityTakenError`) and the use case mapping it (Task 5 unit).

---

### Task 1: Session façade — first-factor-agnostic session start

**Files:**
- Modify: `src/modules/session/application/ports.ts` (`MfaChallenge` gains `amr`)
- Create: `src/modules/session/application/begin-session.ts`
- Create: `src/modules/session/application/start-authenticated-session.use-case.ts` (+ `.spec.ts`)
- Modify: `login.use-case.ts`, `verify-mfa-challenge.use-case.ts` (+ specs), `session.test-support.ts`
- Modify: `src/modules/session/infrastructure/redis-mfa-challenge-store.ts`, `test/integration/mfa-challenge-store.int-spec.ts`
- Modify: `src/modules/session/session-core.module.ts` (provide + export the use case)

**Interfaces:**
- Produces:
  - `MfaChallenge = { userId: string; tokenVersion: number; amr: readonly string[] }` — `amr` is the first factor (`['pwd']` or `['fed']`).
  - `beginSession(deps: StartSessionDeps & { secondFactor: SecondFactor; challenges: MfaChallengeStore }, input: { userId; tokenVersion; amr: readonly string[]; ip; userAgent; clientType: ClientType }): Promise<LoginOutcome>` — enrolled → challenge, else `startSession`.
  - `LoginOutcome` moves to `begin-session.ts` (re-imported by login).
  - `class StartAuthenticatedSessionUseCase { execute(input: { userId: string; tokenVersion: number; amr: readonly string[]; ip: string | null; userAgent: string | null; clientType: ClientType }): Promise<LoginOutcome> }` — exported from `SessionCoreModule`.
  - `VerifyMfaChallengeUseCase` amr = `[...challenge.amr, ...SECOND_FACTOR_AMR[method]]` with `SECOND_FACTOR_AMR = { totp: ['otp','mfa'], recovery: ['mfa'] }`.

- [ ] **Step 1: Failing tests**
  - `start-authenticated-session.use-case.spec.ts`: `not enrolled → tokens whose access claims carry amr ['fed']`; `enrolled → mfa_challenge, store holds amr ['fed'] and the web fingerprint`.
  - `verify-mfa-challenge.use-case.spec.ts`: add `a federated challenge + TOTP yields amr ['fed','otp','mfa']`; existing password case still `['pwd','otp','mfa']`.
  - `login.use-case.spec.ts`: existing challenge test asserts the stored challenge has `amr: ['pwd']`.
  - `mfa-challenge-store.int-spec.ts`: `round-trips amr`; `a challenge written without amr (pre-Phase-9) reads as ['pwd']` (write the hash with raw `hset` without the field).
- [ ] **Step 2:** `pnpm test src/modules/session` → FAIL (missing module / amr undefined).
- [ ] **Step 3:** Implement. Redis store writes `amr` as JSON in the hash; the Lua `HMGET` adds `amr`; parse with a strict string-array check, missing → `['pwd']`, malformed → treat as invalid challenge (undefined). `LoginUseCase` calls `beginSession(..., { amr: ['pwd'] })`. Wire `provideClass(StartAuthenticatedSessionUseCase, [...same deps as LoginUseCase minus CREDENTIALS_VERIFIER])`.
- [ ] **Step 4:** `pnpm test src/modules/session && pnpm test:int test/integration/mfa-challenge-store.int-spec.ts` → PASS; `pnpm test:e2e test/e2e/mfa-login.e2e-spec.ts` still 7/7.

### Task 2: Identity façades for federation

**Files:**
- Modify: `src/modules/identity/domain/user.ts` (+ spec): `static registerFederated({ email: Email; now: Date }): User`
- Create: `src/modules/identity/application/find-user-account.use-case.ts` (+ spec)
- Create: `src/modules/identity/application/register-federated-user.use-case.ts` (+ spec)
- Create: `src/modules/identity/application/notify-login-method-linked.use-case.ts` (+ spec)
- Modify: `application/ports.ts` (`EmailTemplate` += `'login-method-linked'`), `infrastructure/email-templates.ts`, `infrastructure/identity-email.consumer.ts`, `identity-core.module.ts` (provide, export, register topic `federation.identity.linked`)

**Interfaces:**
- Produces:
  - `type UserAccount = { userId: UserId; email: string; emailVerified: boolean; hasPassword: boolean; canAuthenticate: boolean; tokenVersion: number }`
  - `FindUserAccountUseCase.execute(input: { email: string } | { userId: string }): Promise<UserAccount | undefined>` — `email` goes through `Email.create` (invalid → undefined); `canAuthenticate` uses the same rule as `GetUserAuthStateUseCase` (reuse its helper, do not duplicate).
  - `RegisterFederatedUserUseCase.execute({ email: string }): Promise<Result<{ userId: UserId; tokenVersion: number }, EmailTakenError>>` — runs `users.save` inside `uow.run()` (joins an outer transaction).
  - `NotifyLoginMethodLinkedUseCase.execute({ userId: UserId; provider: 'google' }): Promise<Result<'sent' | 'user_missing', never>>` — template `login-method-linked`, data `{ provider, link: APP_LOGIN_URL }`.
  - Event `identity.user.registered_federated` (payload `{ email }`), **not** registered in OutboxTopics.
  - Consumer handler `@OnOutboxMessage('federation.identity.linked', { consumer: 'login-method-linked-notice' })` reads `payload.payload.userId` (strict shape check, throw on malformed like `userIdOf`).

- [ ] **Step 1: Failing tests** — `user.spec.ts`: `registerFederated → verified, no password, raises identity.user.registered_federated only`. `find-user-account.use-case.spec.ts`: `by email is case-insensitive`, `reports hasPassword false for a federated user`, `unknown → undefined`, `locked user → canAuthenticate false`. `register-federated-user.use-case.spec.ts`: `creates a verified user`, `taken email → EmailTakenError`. `notify-login-method-linked.use-case.spec.ts`: `sends login-method-linked to the user's email`.
- [ ] **Step 2:** `pnpm test src/modules/identity` → FAIL.
- [ ] **Step 3:** Implement; template subject "A sign-in method was added to your account", body names the provider and says to reset the password / contact support if it wasn't them.
- [ ] **Step 4:** `pnpm test src/modules/identity` → PASS; `pnpm lint` clean.

### Task 3: Federation domain + identities repository

**Files:**
- Create: `src/modules/federation/domain/federated-identity.ts` (+ spec), `federation.errors.ts`, `federation-policy.ts`
- Create: `src/modules/federation/application/ports.ts` (repository port section)
- Create: `src/modules/federation/infrastructure/typeorm-federated-identity.repository.ts`, `federated-identity.record.ts`, mapper
- Modify: `src/contracts/error-codes.ts` (`FederationErrorCode` + `ERROR_STATUS`)
- Test: `test/integration/federation-repository.int-spec.ts`

**Interfaces:**
- Produces:
  - `FEDERATION_POLICY = { stateTtlMs: minutes(10), linkMaxAuthAgeMs: minutes(10) } as const`
  - `FederationErrorCode = { ProviderDisabled: 'FEDERATION.PROVIDER_DISABLED' (404), StateInvalid: 'FEDERATION.STATE_INVALID' (400), AuthenticationFailed: 'FEDERATION.AUTHENTICATION_FAILED' (401), EmailUnverified: 'FEDERATION.EMAIL_UNVERIFIED' (403), AccountExists: 'FEDERATION.ACCOUNT_EXISTS' (409), IdentityTaken: 'FEDERATION.IDENTITY_TAKEN' (409), AlreadyLinked: 'FEDERATION.ALREADY_LINKED' (409), ReauthRequired: 'FEDERATION.REAUTH_REQUIRED' (403), LastLoginMethod: 'FEDERATION.LAST_LOGIN_METHOD' (409), IdentityNotFound: 'FEDERATION.IDENTITY_NOT_FOUND' (404) }` with one error class each in `federation.errors.ts`.
  - `type Provider = 'google'`; `FederatedIdentity` aggregate: `static link({ userId, provider, subject, email: string | null, emailVerified: boolean, auto: boolean, now }): FederatedIdentity` raises `federation.identity.linked` (payload `{ userId, provider, auto }`); `recordSignIn({ email, emailVerified, now })` updates email / verified / `lastUsedAt`, no event; `unlink(now)` raises `federation.identity.unlinked` (payload `{ userId, provider }`); `reconstitute`.
  - `FEDERATED_IDENTITY_REPOSITORY` / `FederatedIdentityRepository { findBySubject(provider, subject); findById(id); listByUser(userId); save(identity); remove(identity) }`. `save` maps a unique violation (either constraint) to a thrown `ExternalIdentityTakenError` from `src/shared/domain/` (rule: errors repos throw live in shared/domain). The `identities` table has no `version` column: updates are last-write-wins on `email/email_verified/last_used_at` only (ruling to ledger).
- [ ] **Step 1: Failing tests** — aggregate spec (events, recordSignIn has no event, unlink event). Int spec: `round-trips and lists by user`, `findBySubject`, `duplicate subject throws ExternalIdentityTakenError`, `remove deletes the row and writes the unlinked event to the outbox`.
- [ ] **Step 2:** `pnpm test src/modules/federation && pnpm test:int test/integration/federation-repository.int-spec.ts` → FAIL.
- [ ] **Step 3:** Implement (follow `typeorm-mfa-factor.repository.ts` for track()/events; reuse the existing pg unique-violation helper used by the user repository).
- [ ] **Step 4:** same commands → PASS.

### Task 4: OIDC infrastructure — config, PKCE, state store, Google adapter

**Files:**
- Modify: `src/config/env.schema.ts` (+ spec), `.env.example`
- Create: `src/modules/federation/infrastructure/pkce.ts` (+ spec)
- Create: `src/modules/federation/infrastructure/redis-oidc-state-store.ts`
- Create: `src/modules/federation/infrastructure/google-oidc-provider.ts`
- Modify: `src/modules/federation/application/ports.ts`
- Create: `test/support/fake-google.ts` (node:http token + JWKS endpoints, jose-signed RS256 id_tokens; shared by int and e2e)
- Test: `test/integration/oidc-state-store.int-spec.ts`, `test/integration/google-oidc-provider.int-spec.ts`

**Interfaces:**
- Env (all optional): `GOOGLE_OIDC_CLIENT_ID`, `GOOGLE_OIDC_CLIENT_SECRET` (required together — superRefine), `GOOGLE_OIDC_REDIRECT_URI` default `http://localhost:3000/auth/oidc/google/callback`, `GOOGLE_OIDC_AUTHORIZATION_URL` default `https://accounts.google.com/o/oauth2/v2/auth`, `GOOGLE_OIDC_TOKEN_URL` default `https://oauth2.googleapis.com/token`, `GOOGLE_OIDC_JWKS_URL` default `https://www.googleapis.com/oauth2/v3/certs`, `OIDC_RESULT_URL` default `http://localhost:3001/auth/oidc/callback`.
- Ports (federation/application/ports.ts):
  - `type OidcIntent = { kind: 'login' } | { kind: 'link'; userId: string }`
  - `type PendingAuthorization = { nonce: string; codeVerifier: string; bindingHash: string; intent: OidcIntent }`
  - `OIDC_STATES` / `OidcStateStore { save(state: string, value: PendingAuthorization, ttlMs: number): Promise<void>; consume(state: string): Promise<PendingAuthorization | undefined> }` — key `oidc:state:<sha256(state)>`, `SET PX`, consume = `GETDEL` (atomic, single use), strict JSON parse (malformed → undefined).
  - `type ExternalProfile = { subject: string; email: string | null; emailVerified: boolean }`
  - `OIDC_PROVIDER` / `OidcProvider { readonly enabled: boolean; authorizationUrl(input: { state; nonce; codeChallenge }): string; exchange(input: { code; codeVerifier; nonce }): Promise<Result<ExternalProfile, AuthenticationFailedError>> }`
  - `OIDC_SECRETS` / `OidcSecrets { random(): string /* 32 bytes base64url */; challengeOf(verifier: string): string /* S256 */; hash(value: string): string /* sha256 hex */ }` (node:crypto, `pkce.ts`).
- Google adapter: auth URL params `response_type=code, client_id, redirect_uri, scope='openid email', state, nonce, code_challenge, code_challenge_method=S256`. Exchange: `POST token_url` form (`grant_type=authorization_code, code, code_verifier, client_id, client_secret, redirect_uri`) with `AbortSignal.timeout(5000)`; non-2xx, network error, missing `id_token` → `err`. Verify with a module-lifetime `createRemoteJWKSet(new URL(jwksUrl))`, `jwtVerify(idToken, jwks, { issuer: [both], audience: clientId, algorithms: ['RS256'] })`, then `payload.nonce === nonce` (timing-safe) and `typeof sub === 'string'`; `email_verified` only true when strictly `true`. Never log tokens.
- [ ] **Step 1: Failing tests** — `pkce.spec.ts`: RFC 7636 App. B vector `dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk` → `E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM`; `random()` is 43 chars base64url. `env.schema.spec.ts`: `client id without secret is rejected`. State store int: `round-trips`, `consume is single use`, `expires after ttl` (ttl 50ms). Provider int (fake Google): `valid code → profile`, `email_verified "true" string → false`, `wrong audience`, `wrong issuer`, `wrong nonce`, `expired token`, `token endpoint 400` → each `err(AuthenticationFailedError)`; `authorizationUrl contains S256 challenge, state, nonce, scope`.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** `pnpm test src/config src/modules/federation && pnpm test:int test/integration/oidc-state-store.int-spec.ts test/integration/google-oidc-provider.int-spec.ts` → PASS.

### Task 5: Federation use cases (rules 1–4)

**Files:**
- Create in `src/modules/federation/application/`: `start-google-authorization.use-case.ts`, `complete-google-authorization.use-case.ts`, `list-identities.use-case.ts`, `unlink-identity.use-case.ts`, `federation.test-support.ts` (in-memory repo, state store, fake provider, fake account/session ports), specs for each.
- Modify: `ports.ts` (cross-module ports)

**Interfaces:**
- Consumes: Task 1 `StartAuthenticatedSessionUseCase`, Task 2 façades, Task 3/4 ports.
- Ports adapted in Task 6:
  - `USER_ACCOUNTS` / `UserAccounts { find(by: { email: string } | { userId: string }): Promise<UserAccount | undefined>; registerFederated(email: string): Promise<Result<{ userId: string; tokenVersion: number }, DomainError>> }`
  - `SESSION_STARTER` / `SessionStarter { start(input: { userId; tokenVersion; amr: readonly string[]; ip; userAgent; clientType: 'web' }): Promise<FederatedLoginOutcome> }` where `FederatedLoginOutcome` mirrors `LoginOutcome` (federation does not import session types).
- `StartGoogleAuthorizationUseCase.execute(input: { intent: OidcIntent; authTime?: Date }): Promise<Result<{ authorizationUrl: string; binding: string }, ProviderDisabledError | ReauthRequiredError>>` — link intent requires `now - authTime <= linkMaxAuthAgeMs`; generates state, nonce, verifier, binding; saves `bindingHash = hash(binding)`.
- `CompleteGoogleAuthorizationUseCase.execute(input: { state: string | undefined; code: string | undefined; providerError: string | undefined; binding: string | undefined; ip; userAgent }): Promise<Result<{ kind: 'signed_in'; outcome: FederatedLoginOutcome } | { kind: 'linked' }, DomainError>>`
  - Order: provider disabled → consume state (always, first) → missing/unknown state or binding hash mismatch (timing-safe) → `StateInvalid` → `providerError` or missing code → `AuthenticationFailed` → `exchange`.
  - Login intent: (1) `findBySubject` hit → account must exist and `canAuthenticate` else `AuthenticationFailed`; `recordSignIn` in uow; start session with amr `['fed']`. (2/3) else `find({email})`: none → Google email verified? `uow.run`: `registerFederated` + `FederatedIdentity.link(auto:false)` → session; unverified/absent → `EmailUnverified`. Match → both verified and `canAuthenticate` → link (`auto: true`) + session; otherwise `AccountExists`.
  - Link intent: account of `intent.userId` must exist; subject already linked to another user → `IdentityTaken`; same user → `linked` (idempotent); user already has a google identity → `AlreadyLinked`; else link (`auto:false`). Link never needs email match.
  - `ExternalIdentityTakenError` / `EmailTaken` from a race → `AuthenticationFailed`.
- `ListIdentitiesUseCase.execute({ userId }): Promise<{ identities: { id; provider; email; linkedAt; lastUsedAt }[]; hasPassword: boolean }>`
- `UnlinkIdentityUseCase.execute({ userId; identityId }): Promise<Result<void, IdentityNotFoundError | LastLoginMethodError>>` — not found or owned by another user → `IdentityNotFound`; allowed only if `hasPassword || otherIdentities > 0`.
- [ ] **Step 1: Failing tests** (one `it` per line): start — `login url carries S256 challenge and saved state`, `link with auth_time 11 min ago → ReauthRequired`, `disabled → ProviderDisabled`. complete — `known subject → signed_in amr ['fed'] and lastUsedAt updated`, `known subject but suspended user → AuthenticationFailed`, `both verified → auto-link (auto:true event) + signed_in`, `matches email case-insensitively`, `google unverified + local match → AccountExists, no identity`, `local unverified + google verified → AccountExists`, `no match + verified → new federated user + identity`, `no match + unverified → EmailUnverified, no user`, `MFA-enrolled user → mfa_challenge outcome`, `binding mismatch → StateInvalid and state is gone`, `unknown state → StateInvalid`, `provider error param → AuthenticationFailed without exchange`, `exchange failure → AuthenticationFailed`, `link intent: links to that user`, `link intent: subject owned by another user → IdentityTaken`, `link intent: user already has google → AlreadyLinked`, `race (ExternalIdentityTakenError) → AuthenticationFailed`. unlink — `last method → LastLoginMethod`, `with password → removed + unlinked event`, `someone else's identity → IdentityNotFound`.
- [ ] **Step 2:** `pnpm test src/modules/federation` → FAIL. **Step 3:** implement. **Step 4:** → PASS.

### Task 6: HTTP, wiring, e2e, docs

**Files:**
- Create: `src/contracts/federation.schemas.ts` (`OidcCallbackQuerySchema` (all optional strings, max 2048), `StartLinkResponseSchema { authorizationUrl }`, `IdentitiesResponseSchema`, `IdentityIdParamSchema` uuid)
- Create: `src/modules/federation/presentation/oidc.controller.ts`, `me-identities.controller.ts`, `oidc-cookie.ts`
- Create: `src/modules/federation/federation-core.module.ts`, `federation-http.module.ts` (login role), `federation-api.module.ts` (api role)
- Modify: `src/app.module.ts`, `src/shared/infrastructure/throttling/rate-limits.ts`, `src/openapi/*` if needed, `openapi/{login,api}.json` (export)
- Test: `test/e2e/google-oidc.e2e-spec.ts` (fake Google from Task 4 on an ephemeral port; config overrides point the three Google URLs at it)
- Docs: roadmap Phase 9 ticks, `.claude/rules/architecture.md` (federation rule), `CLAUDE.md` none

**Interfaces:**
- Cookie `cornal_oidc` = binding: `HttpOnly; Secure; SameSite=Lax; Path=/auth/oidc; Max-Age=600` (Lax so it survives Google's top-level redirect back); cleared on every callback with the same attributes.
- Routes:
  - `GET /auth/oidc/google/start` (public, `RATE_LIMITS.oidc` = ip 30/min) → 302 to Google + cookie. Disabled → 404 JSON problem.
  - `GET /auth/oidc/google/callback` (public, same limit) → always 302 to `OIDC_RESULT_URL`: success tokens → set `cornal_rt` (existing `refreshCookieOptions`), no query; MFA → `#mfaChallenge=<id>&expiresIn=300`; linked → `?linked=google`; error → `?error=<code>`.
  - `GET /iam/me/identities` (AccessTokenGuard) → 200 `IdentitiesResponse`.
  - `POST /iam/me/identities/google` (AccessTokenGuard, `auth.authTime`) → 200 `{ authorizationUrl }` + `cornal_oidc` cookie.
  - `DELETE /iam/me/identities/:identityId` → 204.
- [ ] **Step 1: Failing e2e** (`google-oidc.e2e-spec.ts`, roles `login` + `api` modules like `org-mfa-required.e2e-spec.ts`; helper `googleSignIn(profile)` = start → read `Location` state/nonce → fake Google mints code for `profile`+nonce → callback with cookie):
  - `existing identity → login` (2nd Google sign-in returns cookie, refresh gives amr ['fed']).
  - `matching email, both verified → auto-link + login-method-linked email` (relay, `sent` has template).
  - `matching email, local unverified → ?error=FEDERATION.ACCOUNT_EXISTS, no identity row`.
  - `matching email, Google unverified → ACCOUNT_EXISTS`.
  - `new verified Google user → signed in, /iam/me/identities lists google, hasPassword false`.
  - `unlink the last method → 409 FEDERATION.LAST_LOGIN_METHOD`; `password user unlinks google → 204`.
  - `MFA-enrolled user → #mfaChallenge, then /auth/mfa/verify gives amr ['fed','otp','mfa']`.
  - `rejects a callback without the binding cookie` and `replayed callback → STATE_INVALID`.
  - `link from settings: fresh login → POST /iam/me/identities/google → callback → ?linked=google`; `token older than 10 min → 403 FEDERATION.REAUTH_REQUIRED` (sign a token with `authTime` in the past via the app's AccessTokenService).
  - `provider disabled (no client id) → start 404 FEDERATION.PROVIDER_DISABLED` (second app instance).
- [ ] **Step 2:** `pnpm test:e2e test/e2e/google-oidc.e2e-spec.ts` → FAIL (404 routes).
- [ ] **Step 3:** Implement controllers (call use cases only), adapters in `federation-core.module.ts` (`USER_ACCOUNTS` from identity façades, `SESSION_STARTER` from `StartAuthenticatedSessionUseCase`, `OIDC_PROVIDER` factory from `APP_CONFIG`), register modules per role in `AppModule.forRole`, `@ApiErrors` for the JSON routes.
- [ ] **Step 4:** Gate: `pnpm format && pnpm lint && pnpm exec tsc --noEmit && pnpm test && pnpm test:int && pnpm test:e2e && pnpm build && pnpm openapi:export` → all green; update roadmap + architecture rule.
