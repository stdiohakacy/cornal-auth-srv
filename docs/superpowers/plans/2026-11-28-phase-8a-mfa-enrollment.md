# Phase 8a — MFA core & TOTP enrollment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A user can enroll a TOTP factor (scan an `otpauth://` QR code, confirm with a code) and receive 10 single-use recovery codes. The `mfa` module exposes a façade that verifies a TOTP or recovery code for a user, with anti-replay. Phase 8b plugs that façade into login and MFA disable.

**Architecture:**
- **New module:** `src/modules/mfa/{domain,application,infrastructure,presentation}`.
- **Domain:**
  - `totp.ts`: RFC 6238 with `node:crypto` HMAC-SHA1;
  - `MfaFactor` aggregate;
  - `MFA_POLICY`.
- **Infrastructure:**
  - AES-256-GCM `SecretBox`, with a key ring from config (`key_id` stored per factor);
  - HMAC recovery-code hasher;
  - TypeORM repositories, where the anti-replay check is a conditional `UPDATE`.
- **Presentation:** `/iam/me/mfa*` routes in the `api` role, behind `AccessTokenGuard`.
- **Cross-module:**
  - mfa reads the user's email through identity's `GetUserEmailsUseCase` façade, adapted to its own port;
  - later phases call `VerifyMfaCodeUseCase`.

**Tech Stack:** `node:crypto` (createHmac, AES-256-GCM, randomBytes, timingSafeEqual), TypeORM, Zod 4, NestJS 12. **No new packages.** The QR image is rendered by the client from `otpauthUri`.

**Spec:**
- `../CORNAL_AUTH_SYSTEM_DESIGN.md` §3.5 (MFA) and §2 (`mfa_factors`, `mfa_recovery_codes` DDL, already in migration `0001-init`);
- roadmap Phase 8.

**Scope split:** 8b (next plan) covers:
- the challenge in Redis and the `Login` integration;
- `POST /auth/mfa/verify`;
- disabling MFA with step-up (bump `token_version`, user revocation, event);
- `mfa_required` checks on login, switch-org and refresh, end to end.

## Global Constraints

- **TOTP parameters:**
  - RFC 6238, HMAC-SHA1, 6 digits, period 30s, window ±1 step;
  - secret is 20 random bytes, base32 (RFC 4648, uppercase, no padding);
  - codes are compared with `timingSafeEqual`.
- **`otpauth://` URI:** `otpauth://totp/{issuer}:{email}?secret={base32}&issuer={issuer}&algorithm=SHA1&digits=6&period=30`, with label and issuer URI-encoded.
  - `issuer` comes from config `MFA_ISSUER`, default `Cornal`.
- **Secret encryption:**
  - AES-256-GCM, random 12-byte IV, AAD = UTF-8 `user_id`;
  - stored layout `iv(12) | tag(16) | ciphertext` in `mfa_factors.secret_ciphertext`, with `key_id` = the kid of the key used.
- **Encryption config:** `MFA_ENCRYPTION_KEYS` is JSON `[{ "kid": "k1", "key": "<base64 of 32 bytes>" }]`.
  - Index 0 encrypts; any listed kid decrypts.
  - Required in `production`. In `development`/`test`, missing → a fixed, publicly known dev key (kid `dev-insecure`) plus a startup warning. It is not ephemeral, so dev factors survive restarts.
- **Recovery-code config:** `MFA_RECOVERY_CODE_KEY` (min 32 chars) is the HMAC-SHA256 key for recovery codes. It is required in production and has the same dev fallback.
- **Recovery codes:**
  - 10 per confirmation, each 10 base32 chars, shown as `xxxxx-xxxxx` in lowercase;
  - input is normalized (trim, drop `-` and spaces, lowercase) before HMAC;
  - stored as `HMAC-SHA256(key, normalized)`;
  - single use through `UPDATE … SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL`;
  - confirming a new factor replaces all previous codes.
- **Anti-replay:** `UPDATE mfa_factors SET last_used_step = $step WHERE id = $id AND last_used_step < $step`. `affected = 0` means the code was already used, or an older step was presented after a newer one.
- **Factor lifecycle:**
  - at most one confirmed TOTP per user (DB unique index);
  - starting an enrollment deletes the user's unconfirmed factors;
  - starting while a confirmed factor exists → 409 `MFA.ALREADY_ENROLLED`.
- **New error codes (`MfaErrorCode`):** `MFA.ALREADY_ENROLLED` 409, `MFA.NOT_ENROLLED` 404, `MFA.INVALID_CODE` 401. They go in `ERROR_STATUS` and `@ApiErrors`.
- **Rate limits:** `RATE_LIMITS.mfaEnroll` `{ ip: 10/hour }`, `RATE_LIMITS.mfaConfirm` `{ ip: 20 / 15 min }`.
- **Events:** `mfa.totp.enrolled` (`{ userId, factorId }`) through the outbox, inside `uow.run()`. The topic is registered, and the consumer comes with audit in P10.
- **Out of scope:** `users.mfa_enabled`. Enrollment state is derived from `mfa_factors` (owned by mfa); identity's column stays untouched.
- **Code rules:**
  - no `any`/`!`; `as` only at trusted boundaries;
  - domain imports only `shared/domain`, `contracts/error-codes` and `node:crypto`;
  - every DB write in `uow.run()`;
  - `#src/` for `../../`;
  - no barrels.

## Review Focus

1. **Replaying the confirmation code:** the code used to confirm enrollment, presented again to `VerifyMfaCodeUseCase` within the same 30s step, must be rejected. Covered by the Task 4 test `rejects the confirmation code when presented again`.
2. **Clock skew and step ordering:** a code from step `t-1` must be accepted, then a code from `t-1` presented after a `t` code has been used must be rejected. Covered by the Task 1 test `verify returns the matched step within ±1` and the Task 3 test `refuses an older step after a newer one`.
3. **Ciphertext bound to the wrong user:** decrypting factor A's secret with user B's id must throw. Covered by the Task 2 test `refuses to decrypt under another user id`.
4. **Recovery code formatting:** `ABCDE-FGHIJ`, `abcdefghij` and `" abcde fghij "` all match the same stored code, and only once. Covered by the Task 3 test `normalizes recovery code input`.
5. **Restarting enrollment:** a second `POST /iam/me/mfa/totp` before confirming replaces the pending secret, so the old QR code stops working. Covered by the Task 4 e2e test `restarting enrollment invalidates the previous secret`.

---

### Task 1: TOTP and base32 (domain)

**Files:**
- Create:
  - `src/modules/mfa/domain/totp.ts`, `src/modules/mfa/domain/totp.spec.ts`;
  - `src/modules/mfa/domain/mfa-policy.ts`.

**Interfaces:**
- Produces:
  ```ts
  // mfa-policy.ts
  export const MFA_POLICY = { digits: 6, periodMs: seconds(30), window: 1, secretBytes: 20, recoveryCodeCount: 10 } as const;
  // totp.ts
  export function base32Encode(bytes: Uint8Array): string;          // RFC 4648, no padding
  export function base32Decode(text: string): Uint8Array;           // case-insensitive, ignores spaces/padding; throws on invalid chars
  export function totpStep(nowMs: number, periodMs?: number): number;
  export function totpCode(secret: Uint8Array, step: number, digits?: number): string; // zero-padded
  /** Matched step (for anti-replay), or undefined. Only digit strings of the right length are tried. */
  export function verifyTotp(secret: Uint8Array, code: string, nowMs: number): number | undefined;
  export function otpauthUri(input: { issuer: string; account: string; secret: Uint8Array }): string;
  ```

- [ ] **Step 1: Write the failing tests.**
  - `matches the RFC 6238 SHA1 test vectors`:
    - secret is ASCII `12345678901234567890`, 8 digits;
    - expected codes: T=59 → `94287082`, 1111111109 → `07081804`, 1111111111 → `14050471`, 1234567890 → `89005924`, 2000000000 → `69279037`, 20000000000 → `65353130`.
  - `produces 6-digit codes by default`: T=59 → `287082`.
  - `verify returns the matched step within ±1`: at `nowMs` with step `s`, codes for `s-1`, `s` and `s+1` return their own step; `s-2` and `s+2` → undefined.
  - `rejects non-digit, short and long codes`: `'12345'`, `'1234567'`, `'abcdef'`, `'28708 '` → undefined.
  - `base32 round-trips and decodes RFC 4648 vectors`: `'foobar'` ↔ `'MZXW6YTBOI'`; lowercase input decodes.
  - `builds an otpauth URI with encoded label and issuer`: the issuer `Cornal` and account `a+b@x.io` give `otpauth://totp/Cornal:a%2Bb%40x.io?secret=…&issuer=Cornal&algorithm=SHA1&digits=6&period=30`.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project unit src/modules/mfa/domain`
  - Expected: FAIL, module not found.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and confirm they pass.**
  - Run: `pnpm vitest run --project unit src/modules/mfa/domain`
  - Expected: PASS.

### Task 2: Config, `SecretBox`, recovery-code hasher

**Files:**
- Modify:
  - `src/config/env.schema.ts` + `env.schema.spec.ts`: `MFA_ENCRYPTION_KEYS`, `MFA_RECOVERY_CODE_KEY`, `MFA_ISSUER`; production refuses to start without the first two;
  - `.env.example`.
- Create:
  - `src/modules/mfa/infrastructure/secret-box.ts`, `secret-box.spec.ts`;
  - `src/modules/mfa/infrastructure/recovery-codes.ts`, `recovery-codes.spec.ts`.

**Interfaces:**
- Produces:
  ```ts
  // secret-box.ts
  export type MfaKey = { kid: string; key: Buffer };   // 32 bytes
  export class SecretBox {
    static fromConfig(keys: AppConfig['MFA_ENCRYPTION_KEYS'], nodeEnv: AppConfig['NODE_ENV']): SecretBox; // dev fallback + warning
    seal(plaintext: Uint8Array, userId: string): { keyId: string; ciphertext: Buffer };
    open(sealed: { keyId: string; ciphertext: Buffer }, userId: string): Uint8Array; // throws on unknown kid / tamper / wrong user
  }
  // recovery-codes.ts
  export class RecoveryCodeHasher {
    constructor(key: string);
    generate(count: number): string[];          // 'xxxxx-xxxxx', lowercase base32
    hash(input: string): Buffer;                // normalize then HMAC-SHA256
  }
  ```
  - Config parse: each `key` decodes to exactly 32 bytes, and kids are unique. Otherwise it is a startup error.

- [ ] **Step 1: Write the failing tests.**
  - `secret-box.spec.ts`:
    - `seals and opens a secret for the same user`;
    - `refuses to decrypt under another user id`;
    - `refuses tampered ciphertext`: flipping one byte throws;
    - `opens with an older key after rotation`: seal with ring `[k1]`, open with ring `[k2, k1]`; `seal` now reports `keyId` `k2`;
    - `uses a fixed dev key when unset outside production and refuses production`.
  - `recovery-codes.spec.ts`:
    - `generates 10 distinct codes in xxxxx-xxxxx form`;
    - `normalizes recovery code input`: the three spellings from Review Focus #4 produce equal hashes; a different code does not.
  - `env.schema.spec.ts`: `MFA_ENCRYPTION_KEYS rejects keys that are not 32 bytes and duplicate kids`, and `production requires MFA keys`.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project unit src/modules/mfa src/config`
  - Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and confirm they pass.**
  - Run: `pnpm vitest run --project unit src/modules/mfa src/config`
  - Expected: PASS.

### Task 3: `MfaFactor` aggregate and repositories

**Files:**
- Create:
  - `src/modules/mfa/domain/mfa-factor.ts`, `mfa-factor.spec.ts`;
  - `src/modules/mfa/domain/mfa.errors.ts`;
  - `src/modules/mfa/application/ports.ts`;
  - `src/modules/mfa/infrastructure/mfa-factor.record.ts`, `mfa-recovery-code.record.ts`;
  - `src/modules/mfa/infrastructure/typeorm-mfa-factor.repository.ts`, `typeorm-recovery-code.repository.ts`.
- Test: `test/integration/mfa-repositories.int-spec.ts`.
- Modify:
  - `src/contracts/error-codes.ts` (`MfaErrorCode`);
  - `src/shared/infrastructure/http/error-status.ts`;
  - the persistence entity list (wherever records are registered).

**Interfaces:**
- Produces:
  ```ts
  // domain
  export type MfaFactorId = Brand<string, 'MfaFactorId'>;
  export class MfaFactor {          // events via createEvent; private ctor
    static enroll(input: { userId: string; keyId: string; ciphertext: Buffer; now: Date }): MfaFactor;
    static reconstitute(props: MfaFactorProps): MfaFactor;
    confirm(now: Date): void;       // raises 'mfa.totp.enrolled'; idempotent guard: invariant if already confirmed
    get id(): MfaFactorId; get userId(): string; get confirmed(): boolean; get sealed(): { keyId: string; ciphertext: Buffer };
  }
  export class MfaAlreadyEnrolledError, MfaNotEnrolledError, MfaInvalidCodeError // DomainError with MfaErrorCode
  // application/ports.ts
  export const MFA_FACTOR_REPOSITORY = Symbol(...); export interface MfaFactorRepository {
    confirmedOf(userId: string): Promise<MfaFactor | undefined>;
    pendingOf(userId: string): Promise<MfaFactor | undefined>;
    deletePendingOf(userId: string): Promise<void>;
    save(factor: MfaFactor): Promise<void>;
    /** Anti-replay: true only if `step` is newer than the last accepted step. */
    consumeStep(factorId: MfaFactorId, step: number): Promise<boolean>;
  }
  export const RECOVERY_CODE_REPOSITORY = Symbol(...); export interface RecoveryCodeRepository {
    replaceAll(userId: string, hashes: readonly Buffer[]): Promise<void>;
    consume(userId: string, hash: Buffer): Promise<boolean>;
    remaining(userId: string): Promise<number>;
  }
  export const MFA_SECRETS = Symbol(...);   // port over SecretBox
  export const RECOVERY_CODES = Symbol(...); // port over RecoveryCodeHasher
  export const MFA_ACCOUNT_LABEL = Symbol(...); export interface MfaAccountLabel { emailOf(userId: string): Promise<string | undefined> }
  ```

- [ ] **Step 1: Write the failing tests.**
  - Unit:
    - `MfaFactor.confirm raises mfa.totp.enrolled once`;
    - `enroll starts unconfirmed`.
  - Integration (real PG):
    - `consumes a step once`: `consumeStep(id, s)` → true, then again → false;
    - `refuses an older step after a newer one`: after `s`, step `s-1` → false;
    - `allows one confirmed factor per user`: a second confirmed save throws a unique-violation infrastructure error;
    - `deletePendingOf removes only unconfirmed factors`;
    - `consumes a recovery code once`;
    - `replaceAll drops previous codes`;
    - `remaining counts unused codes`.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project unit src/modules/mfa && pnpm vitest run --project integration test/integration/mfa-repositories.int-spec.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Repositories follow the existing TypeORM repository and mapper pattern.
  - `consumeStep` and `consume` are single conditional `UPDATE`s that read the affected-row count, through the current UoW transaction's manager.
- [ ] **Step 4: Run the tests and confirm they pass.**
  - Same commands. Expected: PASS.

### Task 4: Enrollment use cases, façade, HTTP

**Files:**
- Create:
  - `src/modules/mfa/application/start-totp-enrollment.use-case.ts`;
  - `confirm-totp-enrollment.use-case.ts`;
  - `verify-mfa-code.use-case.ts`;
  - `get-mfa-status.use-case.ts`, plus a spec for each, sharing `mfa.test-support.ts` (in-memory repos).
  - `src/contracts/mfa.schemas.ts`.
  - `src/modules/mfa/presentation/me-mfa.controller.ts`.
  - `src/modules/mfa/mfa-core.module.ts`: use cases, repositories, adapters, outbox topic registration; exports `VerifyMfaCodeUseCase`.
  - `src/modules/mfa/mfa-api.module.ts`: controller, imports `SessionGuardModule` and `MfaCoreModule`.
  - `test/e2e/mfa-enrollment.e2e-spec.ts`.
- Modify:
  - `src/app.module.ts`: `MfaApiModule` in the `api` role;
  - `src/shared/infrastructure/throttling/rate-limits.ts`;
  - `src/openapi/app-openapi.ts` if needed (guards are already mapped).

**Interfaces:**
- Consumes: Tasks 1–3; identity's `GetUserEmailsUseCase`, adapted to `MfaAccountLabel` in `mfa-core.module.ts`.
- Produces:
  ```ts
  StartTotpEnrollmentUseCase.execute({ userId }): Promise<Result<{ factorId: string; otpauthUri: string; secret: string /* base32 */ }, MfaAlreadyEnrolledError>>
  ConfirmTotpEnrollmentUseCase.execute({ userId, code }): Promise<Result<{ recoveryCodes: string[] }, MfaNotEnrolledError | MfaInvalidCodeError>>
  /** Façade for 8b (login challenge, disable). Exactly one of code / recoveryCode. */
  VerifyMfaCodeUseCase.execute({ userId, code?: string, recoveryCode?: string }): Promise<Result<{ method: 'totp' | 'recovery' }, MfaNotEnrolledError | MfaInvalidCodeError>>
  GetMfaStatusUseCase.execute({ userId }): Promise<{ totp: 'none' | 'pending' | 'enabled'; recoveryCodesRemaining: number }>
  ```
- **Routes**, all behind `AccessTokenGuard`, using the token's `sub`:

  | Route | Throttle | Response |
  |---|---|---|
  | `POST /iam/me/mfa/totp` | `mfaEnroll` | 201 `{ factorId, otpauthUri, secret }` |
  | `POST /iam/me/mfa/totp/confirm` with body `{ code }` | `mfaConfirm` | 200 `{ recoveryCodes }` |
  | `GET /iam/me/mfa` | none | 200 status |

  - Bodies use `z.strictObject`, and `code` matches `/^\d{6}$/`.
- **Confirm flow:**
  1. Decrypt the pending factor; `verifyTotp`.
  2. Inside one `uow.run()`: `consumeStep`, `factor.confirm`, save, replace the recovery codes.
  3. Return the raw codes once.
  - Raw codes never enter the outbox or the logs.
- **VerifyMfaCode flow:**
  - TOTP: decrypt the confirmed factor, `verifyTotp` → `consumeStep` in `uow.run()`; false → `MfaInvalidCodeError`.
  - Recovery code: `consume(hash)` in `uow.run()`.
  - No factor → `MfaNotEnrolledError`.

- [ ] **Step 1: Write the failing tests.**
  - Unit:
    - `start replaces a pending factor and refuses when already enrolled`;
    - `confirm with a wrong code fails and leaves the factor pending`;
    - `confirm returns 10 recovery codes and stores only hashes`;
    - `rejects the confirmation code when presented again`: confirm with code C, then `VerifyMfaCode({ code: C })` in the same step → `MfaInvalidCodeError`;
    - `verify accepts a recovery code once`;
    - `verify without a factor → MfaNotEnrolledError`.
  - E2e (real app, `api` role):
    - `enrolls, confirms and reports status`: compute the code from the returned `secret` with `totpCode`; status goes `none` → `pending` → `enabled`, with 10 remaining;
    - `restarting enrollment invalidates the previous secret`: confirming with a code from the first secret → 401 `MFA.INVALID_CODE`;
    - `refuses a second enrollment once enabled`: 409 `MFA.ALREADY_ENROLLED`;
    - `requires an access token`: 401.
- [ ] **Step 2: Run the tests and watch them fail.**
  - Run: `pnpm vitest run --project unit src/modules/mfa && pnpm vitest run --project e2e test/e2e/mfa-enrollment.e2e-spec.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement.** Wire the modules and register the `mfa.totp.enrolled` topic.
- [ ] **Step 4: Run the full gate.**
  - Run: `pnpm format && pnpm lint && pnpm exec tsc --noEmit && pnpm test && pnpm test:int && pnpm test:e2e && pnpm build && pnpm openapi:export`
  - Expected: all green, and `openapi/api.json` contains the 3 new routes.
- [ ] **Step 5: Update the docs.**
  - Roadmap Phase 8: mark the 8a items done; leave the 8b items open.
  - `.claude/rules/architecture.md`: one line on MFA keys and recovery codes.
  - `.env.example`: the MFA variables.
