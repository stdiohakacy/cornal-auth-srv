# Phase 8b — MFA at login, disable with step-up, org enforcement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** MFA becomes part of authentication.
- A user with a confirmed TOTP factor gets an MFA challenge after the password and only receives tokens after `POST /auth/mfa/verify`.
- Disabling MFA requires a fresh code and bumps `token_version`.
- An org admin can set `mfa_required`, and the existing gates then hold end to end: login, switch-org and refresh only scope a session to that org if it proved a second factor.

**Architecture:**
- **Session module** owns the login flow:
  - a Redis-backed `MfaChallengeStore` (Lua for atomic attempt counting);
  - `LoginUseCase` returns either tokens or a challenge;
  - a new `VerifyMfaChallengeUseCase` finishes the login.
  - It talks to mfa through a session port `SecondFactor`, adapted in `session-core.module.ts` from mfa's `VerifyMfaCodeUseCase` and a new `HasMfaUseCase`.
- **Mfa module** gets `DisableTotpUseCase`. It calls identity's new façade `RevokeUserTokensUseCase` inside the same `uow.run()`; a nested run joins the outer transaction.
- **Organization module** gets `UpdateOrgSettingsUseCase` and `PATCH /iam/orgs/:orgId/settings`, guarded by the existing `org:manage` permission.

**Tech Stack:** NestJS 12, ioredis 6 (`eval` Lua), Zod 4, existing UoW, outbox and revocation. **No new packages.**

**Spec:**
- `../CORNAL_AUTH_SYSTEM_DESIGN.md` §3.5 (MFA login challenge, disable via step-up) and §3.2 (`mfa_required`);
- roadmap Phase 8, the 8b items;
- plan `2026-11-28-phase-8a-mfa-enrollment.md`, which produced `VerifyMfaCodeUseCase`.

## Global Constraints

- **Challenge:**
  - 32 random bytes, base64url; only `sha256(challengeId)` is used as the Redis key `mfa:challenge:{hash}`;
  - value `{ userId, tokenVersion, fingerprint, attempts }`; TTL **5 minutes**; at most **5 attempts**;
  - the attempt counter is incremented atomically **before** the code is checked;
  - the challenge is deleted on success (single use) and once attempts are exhausted.
- **Device fingerprint:** `sha256(userAgent ?? '' + '|' + clientType)`, where `clientType` is `mobile` when `x-client-type: mobile` and `web` otherwise. A mismatch counts as a failed attempt. IP is deliberately excluded, because mobile networks change it.
- **`amr` values (RFC 8176):**
  - password only → `['pwd']`;
  - password + TOTP → `['pwd', 'otp', 'mfa']`;
  - password + recovery code → `['pwd', 'mfa']`.
  - `orgAllowedFor` changes from `amr.includes('otp')` to `amr.includes('mfa')`, so a recovery-code login can still enter an MFA-required org.
- **Login response:** always HTTP 200, body is a union.
  - No MFA: the existing `TokenResponse`, with the cookie or mobile refresh token as today.
  - MFA: `{ mfaRequired: true, challengeId, expiresIn: 300 }`, with no tokens and no cookie.
  - The credential checks (rate limit, lockout, Argon2) are unchanged and run first.
- **`POST /auth/mfa/verify`** (login role):
  - body is `{ challengeId, code }` (6 digits) **or** `{ challengeId, recoveryCode }`;
  - success: same response and cookie as a plain login;
  - unknown, expired, exhausted, wrong-device challenge, or `tokenVersion` changed since the password step: 401 `MFA.CHALLENGE_INVALID`;
  - wrong code: 401 `MFA.INVALID_CODE`;
  - throttle `RATE_LIMITS.mfaVerify { ip: 30/min }`.
- **Disable:** `DELETE /iam/me/mfa/totp` (api role), body `{ code }` or `{ recoveryCode }`, returns 204.
  1. Step-up = `VerifyMfaCodeUseCase` succeeds now; failures return its errors.
  2. Then, in one `uow.run()`: delete the confirmed factor and all recovery codes; `RevokeUserTokensUseCase` runs `user.revokeTokens(now)` (`tokenVersion++`) and `revocations.issue({ kind: 'user', minVersion: tokenVersion, reason: 'mfa_disabled' })`.
  3. Raise the domain event `mfa.totp.disabled`. Like `mfa.totp.enrolled`, it is not registered in `OutboxTopics` until the P10 audit consumer exists.
- **Org setting:** `PATCH /iam/orgs/:orgId/settings` with body `{ mfaRequired: boolean }`, `@RequirePermissions('org:manage')`, returns 204.
  - Turning it **on** bumps `organizations.authz_epoch` and issues an `org` revocation (`minVersion = new epoch`, `reason: 'mfa_required'`). Org-scoped tokens minted earlier then get 401 `token_stale`, and refresh re-runs `orgAllowedFor`.
  - Turning it off changes only the flag. Setting it to the current value is a no-op: no revocation.
- **New error code:** `MFA.CHALLENGE_INVALID` → 401.
- **Code rules:**
  - no `any`/`!`;
  - application layers do not import infrastructure (lint);
  - every DB write in `uow.run()`;
  - raw challenge ids and codes are never logged.

## Review Focus

1. **Brute force across challenges:**
   - five wrong codes kill the challenge; a sixth attempt with the *right* code must still fail;
   - a fresh password login is needed, and it is rate-limited.
   - Covered by the Task 2 test `kills the challenge after 5 attempts even for the right code`.
2. **Challenge theft:** a `challengeId` replayed from another user agent must fail and must burn an attempt. Covered by the Task 1 test `counts a wrong fingerprint as a failed attempt`.
3. **Password changed between steps:** a challenge minted before a password reset must not yield tokens. Covered by the Task 2 test `refuses a challenge minted before the password changed`.
4. **Code replay at login:** the TOTP code used in one successful verify cannot be reused for a second login within the same step. Covered by the Task 2 e2e test `a TOTP code logs in once`.
5. **Enabling `mfa_required` while members are signed in:**
   - a member's existing org-scoped token must stop working;
   - refresh must drop the org;
   - switching back must return 403 `ORG.MFA_REQUIRED`, while an MFA user can still switch.
   - Covered by the Task 4 e2e test `enabling mfa_required evicts members without a second factor`.

---

### Task 1: `amr` = `mfa` gate and the Redis challenge store

**Files:**
- Modify:
  - `src/modules/session/application/ports.ts`: `orgAllowedFor` checks `'mfa'`; new ports `MFA_CHALLENGES`/`MfaChallengeStore` and `SECOND_FACTOR`/`SecondFactor`;
  - the specs that assert `'otp'` (`switch-organization`, `refresh-session`, `login`);
  - `src/contracts/error-codes.ts` (`MFA.CHALLENGE_INVALID`) and `error-status.ts`.
- Create:
  - `src/modules/session/infrastructure/redis-mfa-challenge-store.ts`;
  - `test/integration/mfa-challenge-store.int-spec.ts`.

**Interfaces:**
- Produces:
  ```ts
  // session/application/ports.ts
  export type MfaChallenge = { readonly userId: string; readonly tokenVersion: number };
  export const MFA_CHALLENGES = Symbol('MFA_CHALLENGES');
  export interface MfaChallengeStore {
    create(input: MfaChallenge & { fingerprint: string }): Promise<{ challengeId: string; expiresInSeconds: number }>;
    /** Counts the attempt first; undefined when unknown, expired, exhausted (>5) or wrong fingerprint. */
    attempt(challengeId: string, fingerprint: string): Promise<MfaChallenge | undefined>;
    /** Single use: deletes it. */
    consume(challengeId: string): Promise<void>;
  }
  export const SECOND_FACTOR = Symbol('SECOND_FACTOR');
  export interface SecondFactor {
    isEnrolled(userId: string): Promise<boolean>;
    verify(input: { userId: string; code?: string; recoveryCode?: string }): Promise<Result<{ method: 'totp' | 'recovery' }, DomainError>>;
  }
  export const deviceFingerprint: (userAgent: string | null, clientType: 'web' | 'mobile') => string;
  export const MFA_CHALLENGE_POLICY = { ttlMs: minutes(5), maxAttempts: 5 } as const; // session/domain/session-policy.ts
  ```

- [ ] **Step 1: Write the failing tests.**
  - Unit (`ports.spec` or the existing session specs): `orgAllowedFor allows mfa amr and refuses pwd-only for MFA orgs`. `['pwd','mfa']` is allowed and `['pwd','otp']` alone is not.
  - Integration, against real Redis:
    - `returns the challenge for the right fingerprint`;
    - `counts a wrong fingerprint as a failed attempt`: 1 wrong-fingerprint attempt plus 4 right ones still work; the 6th call → undefined;
    - `expires after the TTL`: use a store built with `ttlMs` 1000 and wait 1.2s;
    - `consume makes it single use`;
    - `stores only the hash of the challenge id`: `KEYS mfa:challenge:*` does not contain the raw id.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project unit src/modules/session && pnpm vitest run --project integration test/integration/mfa-challenge-store.int-spec.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement.**
  - One Lua script for `attempt`: `HINCRBY attempts`; if > max → `DEL` and return nil; return the fields.
  - Fingerprint comparison happens in Node after the increment.
  - `create` uses `HSET` + `PEXPIRE`.
- [ ] **Step 4: Run the tests and confirm they pass.** Same commands. Expected: PASS.

### Task 2: Login challenge and `POST /auth/mfa/verify`

**Files:**
- Create:
  - `src/modules/mfa/application/has-mfa.use-case.ts` (+ spec), exported from `MfaCoreModule`;
  - `src/modules/session/application/verify-mfa-challenge.use-case.ts` (+ spec);
  - `src/modules/session/application/start-session.ts`: the session start and default-org selection, extracted from `LoginUseCase` so both use cases share it;
  - `test/e2e/mfa-login.e2e-spec.ts`.
- Modify:
  - `src/modules/session/application/login.use-case.ts` (+ spec);
  - `src/modules/session/presentation/session.controller.ts` (`login` response union; new `verifyMfa` route);
  - `src/contracts/session.schemas.ts` (`MfaChallengeResponseSchema`, `LoginResponseSchema`, `VerifyMfaRequestSchema`);
  - `src/modules/session/session-core.module.ts` (imports `MfaCoreModule`; provides `SECOND_FACTOR` and `MFA_CHALLENGES`);
  - `rate-limits.ts` (`mfaVerify`).

**Interfaces:**
- Consumes:
  - Task 1 ports;
  - 8a `VerifyMfaCodeUseCase`;
  - identity `UserAuthStateReader` (`USER_AUTH_STATE`, already in session ports).
- Produces:
  ```ts
  export type LoginOutcome =
    | { readonly kind: 'tokens'; readonly tokens: IssuedTokens }
    | { readonly kind: 'mfa_challenge'; readonly challengeId: string; readonly expiresInSeconds: number };
  LoginUseCase.execute({ email, password, ip, userAgent, clientType }): Promise<Result<LoginOutcome, E>>;
  VerifyMfaChallengeUseCase.execute({ challengeId, code?, recoveryCode?, ip, userAgent, clientType })
    : Promise<Result<IssuedTokens, MfaChallengeInvalidError | MfaInvalidCodeError | MfaNotEnrolledError>>;
  HasMfaUseCase.execute({ userId }): Promise<boolean>;  // confirmed TOTP factor exists
  ```
- **Verify flow:**
  1. `attempt(challengeId, fingerprint)`; undefined → `MfaChallengeInvalidError`.
  2. Read the user's auth state: `canAuthenticate` must be true and `tokenVersion` must equal the challenge's; otherwise `consume` it and return `MfaChallengeInvalidError`.
  3. `secondFactor.verify`; on an error, return it (the attempt is already counted).
  4. `consume`.
  5. `startSession(amr by method)` and issue tokens.

- [ ] **Step 1: Write the failing tests.**
  - Unit, with an in-memory challenge store and a fake `SecondFactor`:
    - `login without MFA issues tokens as before`;
    - `login with MFA returns a challenge and starts no session`;
    - `verify issues tokens with amr pwd+otp+mfa for TOTP and pwd+mfa for recovery`;
    - `kills the challenge after 5 attempts even for the right code`;
    - `refuses a challenge minted before the password changed`;
    - `does not consume the challenge on a wrong code`: attempt 2 with the right code succeeds.
  - E2e (login role with `MfaApiModule` imported for enrollment):
    - `enrolled user: login → challenge → verify → tokens with org scope`;
    - `a TOTP code logs in once`: a second login with the same code in the same step → 401 `MFA.INVALID_CODE`;
    - `recovery code login works once`;
    - `web client gets the refresh cookie only after verify`: login sets no `Set-Cookie`, verify does;
    - `challenge from another user agent fails`;
    - `user without MFA still logs in directly`.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project unit src/modules/session src/modules/mfa && pnpm vitest run --project e2e test/e2e/mfa-login.e2e-spec.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Update `@ApiResult` for `login` to the union schema, and give `verifyMfa` its own `@ApiResult` and `@ApiErrors`.
  - Existing e2e tests that assume `login` → tokens stay green, because their users have no MFA.
- [ ] **Step 4: Run the tests and confirm they pass.**
  - Run: same commands, plus `pnpm test:e2e`, so every existing login test still passes.
  - Expected: PASS.

### Task 3: Disable MFA with step-up

**Files:**
- Create:
  - `src/modules/identity/application/revoke-user-tokens.use-case.ts` (+ spec), exported from `IdentityCoreModule`;
  - `src/modules/mfa/application/disable-totp.use-case.ts` (+ spec);
  - `test/e2e/mfa-disable.e2e-spec.ts`.
- Modify:
  - `src/modules/identity/domain/user.ts` (`revokeTokens(now)`: `tokenVersion++`, no password change) + spec;
  - `src/modules/mfa/domain/mfa-factor.ts` (`disable(now)` raises `mfa.totp.disabled`);
  - the mfa repositories (`deleteConfirmedOf(userId)`, and `replaceAll(userId, [])` reused for the codes);
  - `me-mfa.controller.ts` (`DELETE totp`);
  - `src/contracts/mfa.schemas.ts` (`DisableTotpRequestSchema`, a union of `{code}` and `{recoveryCode}`);
  - `mfa-core.module.ts`.

**Interfaces:**
- Produces:
  ```ts
  RevokeUserTokensUseCase.execute({ userId, reason: 'mfa_disabled' }): Promise<void>; // runs in the caller's uow (nested run joins)
  DisableTotpUseCase.execute({ userId, code?, recoveryCode? }): Promise<Result<void, MfaNotEnrolledError | MfaInvalidCodeError>>;
  ```
  - The revocation reason union in `shared/domain/revocation.ts` gains `'mfa_disabled' | 'mfa_required'`.

- [ ] **Step 1: Write the failing tests.**
  - Unit:
    - `disable requires a valid code and leaves MFA on otherwise`;
    - `disable deletes the factor and codes, bumps tokenVersion and issues a user revocation` (with `RecordingRevocationIssuer`);
    - `User.revokeTokens bumps tokenVersion without touching the password`.
  - E2e:
    - `disable with a code: old access token gets 401 token_stale within 1s, status becomes none, next login has no challenge`;
    - `disable with a wrong code → 401 MFA.INVALID_CODE and MFA stays enabled`;
    - `disable with a recovery code works`.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project unit src/modules/mfa src/modules/identity && pnpm vitest run --project e2e test/e2e/mfa-disable.e2e-spec.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The verify and the destructive writes share one `uow.run()`, so a failure rolls back the consumed code too.
- [ ] **Step 4: Run the tests and confirm they pass.** Same commands. Expected: PASS.

### Task 4: Org `mfa_required` setting, end to end

**Files:**
- Create:
  - `src/modules/organization/application/update-org-settings.use-case.ts` (+ spec);
  - `test/e2e/org-mfa-required.e2e-spec.ts`.
- Modify:
  - `src/modules/organization/domain/organization.ts` (`requireMfa(value)`: returns whether anything changed; turning it on calls `bumpAuthzEpoch()`) + spec;
  - the org repository (persist `mfa_required`; check it already does);
  - `organizations.controller.ts` (`PATCH orgs/:orgId/settings`);
  - `src/contracts/organization.schemas.ts` (`UpdateOrgSettingsRequestSchema`, strict `{ mfaRequired: boolean }`);
  - `organization-core.module.ts`.

**Interfaces:**
- Produces: `UpdateOrgSettingsUseCase.execute({ orgId, mfaRequired }): Promise<Result<void, OrgNotFoundError-equivalent>>`. Use the module's existing not-found error for an unknown org.

- [ ] **Step 1: Write the failing tests.**
  - Unit:
    - `enabling bumps the epoch and issues an org revocation`;
    - `disabling only flips the flag`;
    - `same value is a no-op`.
  - E2e (api role plus login modules, as `revocation-enforcement.e2e-spec.ts` does): `enabling mfa_required evicts members without a second factor`.
    - The owner and member log in without MFA. The owner first enrolls MFA and logs in again through a challenge, so the owner keeps access.
    - The owner sets `mfaRequired: true` → 204.
    - The member's old org token on `/iam/orgs/:id/members` → 401 `token_stale`, within 1s after `relay()`.
    - The member's refresh → token without `org`.
    - The member's switch → 403 `ORG.MFA_REQUIRED`.
    - The owner's new MFA session switch → 200.
    - Without `org:manage` (the member) → 403.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project unit src/modules/organization && pnpm vitest run --project e2e test/e2e/org-mfa-required.e2e-spec.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the full gate.**
  - Run: `pnpm format && pnpm lint && pnpm exec tsc --noEmit && pnpm test && pnpm test:int && pnpm test:e2e && pnpm build && pnpm openapi:export`
  - Expected: all green. `openapi/login.json` has `/auth/mfa/verify`; `openapi/api.json` has `DELETE /iam/me/mfa/totp` and `PATCH /iam/orgs/{orgId}/settings`.
- [ ] **Step 5: Update the docs.**
  - Roadmap Phase 8: mark 8b done and record the rulings.
  - `.claude/rules/architecture.md`: `amr` `mfa` gates MFA orgs; login returns a challenge for enrolled users.
