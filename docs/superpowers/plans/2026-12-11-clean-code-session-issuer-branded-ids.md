# Clean Code: SessionIssuer & Branded Ids Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the 7-dependency bag duplicated across three session use cases, and remove the unchecked `as XxxId` assertions from the application/presentation layers.

**Architecture:** Behaviour-preserving refactor. (1) `startSession`/`beginSession` free functions become two injectable classes, `SessionIssuer` and `SecondFactorGate`, so each use case injects one collaborator instead of re-bundling seven. (2) Ports that hand out ids the system itself generated (`SystemRoleLookup`, `RoleView`, `InvitationGrant`) are typed with branded ids, so the casts disappear at the source; remaining string → id conversions go through `parseId` (malformed = not found) or a new `requireId` (malformed = bug, throws).

**Tech Stack:** NestJS 12 ESM, TypeScript strict, Vitest. No new packages.

**Spec:** Clean-code review of 2026-12-11 (items 1 and 2), `templates/clean-code-typescript/README.md` (Functions: "Function arguments (2 or fewer ideally)", "Don't repeat yourself"; "Use type system"), `.claude/rules/architecture.md` ("No `as` except at trusted boundaries (DB row → branded id)").

## Global Constraints

- Behaviour must not change: every existing unit/integration/e2e test passes unchanged except for constructor calls and id literals in specs.
- application/ stays free of `@nestjs/*` and typeorm; new classes are wired with `provideClass` in `session-core.module.ts`.
- `as` remains allowed only in infrastructure mappers (DB row → branded id), in `shared/domain/id.ts`, and in spec/test-support files.
- Imports end in `.js`; `#src/...` for paths that leave the module.
- Do not commit unless the user asks.

## Review Focus

- Federated sign-in of an MFA-enrolled user must still get an `mfa_challenge` (not tokens) — covered by existing `start-authenticated-session.use-case.spec.ts`; must stay green.
- `RevokeUserTokensUseCase` / `FindUserAccountUseCase` called with a non-UUID id (`'nobody'`) must still return "not found", not throw — add the assertion in Task 3.
- `UpdateMemberUseCase` with duplicate or unknown role ids must still return `RoleNotFoundError` / de-duplicate — existing `organization-management.spec.ts` covers it; must stay green.
- `findMemberInOrg` with a malformed membership id must return `MemberNotFoundError`, not a 500 — add the test in Task 3.
- Nest DI must resolve `SessionIssuer`/`SecondFactorGate` in every role that builds the session module (`login`, `api`) — verified by `pnpm test:e2e`.

---

### Task 1: SessionIssuer and SecondFactorGate (review item 1)

**Files:**
- Create: `src/modules/session/application/session-issuer.ts` (replaces `start-session.ts`)
- Create: `src/modules/session/application/second-factor-gate.ts` (replaces `begin-session.ts`)
- Delete: `src/modules/session/application/start-session.ts`, `src/modules/session/application/begin-session.ts`
- Modify: `login.use-case.ts`, `start-authenticated-session.use-case.ts`, `verify-mfa-challenge.use-case.ts`, `session-core.module.ts:146-181`
- Modify tests: `login.use-case.spec.ts`, `start-authenticated-session.use-case.spec.ts`, `verify-mfa-challenge.use-case.spec.ts`, `session.test-support.ts`

**Interfaces:**
- Produces:
  - `class SessionIssuer { constructor(sessions: SessionRepository, refreshTokens: RefreshTokenFactory, accessTokens: AccessTokenService, orgs: OrgContextReader, uow: UnitOfWork, clock: Clock, ttl: SessionTtl); start(input: StartSessionInput): Promise<IssuedTokens> }` where `StartSessionInput = { userId: string; tokenVersion: number; amr: readonly string[]; ip: string | null; userAgent: string | null }` (body = current `startSession`).
  - `class SecondFactorGate { constructor(issuer: SessionIssuer, secondFactor: SecondFactor, challenges: MfaChallengeStore); begin(input: StartSessionInput & { clientType: ClientType }): Promise<LoginOutcome> }` (body = current `beginSession`). `LoginOutcome` type moves here; `login.use-case.ts` keeps re-exporting it.
  - `LoginUseCase(credentials: CredentialsVerifier<E>, gate: SecondFactorGate)`
  - `StartAuthenticatedSessionUseCase(gate: SecondFactorGate)`
  - `VerifyMfaChallengeUseCase(challenges, authState, secondFactor, issuer: SessionIssuer, audit)`
  - test-support: `sessionIssuer(deps: { sessions: SessionRepository; orgs: OrgContextReader; accessTokens: AccessTokenService }): SessionIssuer` using `sequentialRefreshTokens()`, `passthroughUow`, `clockAt(NOW)`, `TTL`.

- [ ] **Step 1: Run the baseline**

Run: `pnpm test && pnpm lint`
Expected: all unit tests PASS, lint clean. Record the test count.

- [ ] **Step 2: Update the three specs to the new constructors**

Build the use cases with `new LoginUseCase(credentials, new SecondFactorGate(sessionIssuer({ sessions, orgs, accessTokens: tokens.service }), secondFactor, challenges))`, `new StartAuthenticatedSessionUseCase(new SecondFactorGate(...))`, `new VerifyMfaChallengeUseCase(challenges, authState, secondFactor, sessionIssuer({...}), audit)`. Assertions stay untouched.

- [ ] **Step 3: Run specs to verify they fail**

Run: `pnpm vitest run --project unit src/modules/session/application`
Expected: FAIL (`SessionIssuer` / `SecondFactorGate` not found).

- [ ] **Step 4: Implement `SessionIssuer` and `SecondFactorGate`, switch the three use cases, delete the two old files**

Move the bodies verbatim; keep the existing doc comments on the classes.

- [ ] **Step 5: Wire DI in `session-core.module.ts`**

```ts
provideClass(SessionIssuer, [SESSION_REPOSITORY, REFRESH_TOKEN_FACTORY, ACCESS_TOKEN_SERVICE, ORG_CONTEXT_READER, UNIT_OF_WORK, CLOCK, SESSION_TTL]),
provideClass(SecondFactorGate, [SessionIssuer, SECOND_FACTOR, MFA_CHALLENGES]),
provideClass(LoginUseCase, [CREDENTIALS_VERIFIER, SecondFactorGate]),
provideClass(StartAuthenticatedSessionUseCase, [SecondFactorGate]),
provideClass(VerifyMfaChallengeUseCase, [MFA_CHALLENGES, USER_AUTH_STATE, SECOND_FACTOR, SessionIssuer, AUDIT_RECORDER]),
```

- [ ] **Step 6: Verify**

Run: `pnpm build && pnpm lint && pnpm test`
Expected: build OK, lint clean, same test count as Step 1, all PASS.
Run: `grep -rn "startSession\|beginSession" src test`
Expected: no output.

---

### Task 2: Branded ids on organization ports (review item 2, part A)

**Files:**
- Modify: `src/modules/organization/application/ports.ts` (`SystemRoleLookup`, `RoleView`, `InvitationGrant`)
- Modify: `src/modules/organization/infrastructure/organization-queries.ts` (RoleView rows → `id: row.id as RoleId`, the trusted DB boundary)
- Modify: `src/modules/organization/organization-core.module.ts:110-120` and the invitation-gateway adapter (system role ids and grant ids typed at the adapter)
- Modify: `create-organization.use-case.ts:58`, `member-guards.ts:22-28`, `update-member.use-case.ts:120-160`, `accept-invitation.use-case.ts:46-55`
- Test: `src/modules/organization/application/organization.test-support.ts` (fakes return branded ids)

**Interfaces:**
- Produces:
  - `SystemRoleLookup { ownerRoleId(): RoleId; memberRoleId(): RoleId }`
  - `RoleView.id: RoleId`
  - `InvitationGrant.orgId: OrganizationId`, `InvitationGrant.roleIds: readonly RoleId[]`
  - `isActiveOwner(member: Membership, ownerRoleId: RoleId): boolean`
  - `UpdateMemberUseCase.permissionsTouched` returns `Result<{ touched: (readonly string[])[]; roleIds: readonly RoleId[] | undefined }, RoleNotFoundError>`; `roleIds` = ids of the validated `next` roles; `applyChange(member, roleIds, status)` uses them instead of `change.roleIds as RoleId[]`.

- [ ] **Step 1: Change the port types and the test-support fakes**

- [ ] **Step 2: Run typecheck to list the breakages**

Run: `pnpm build`
Expected: FAIL only at the casts/adapters listed in Files.

- [ ] **Step 3: Fix each site — delete the `as RoleId` / `as OrganizationId` casts in application/, add `as` only in the infrastructure mapper/adapter that reads DB rows**

- [ ] **Step 4: Verify**

Run: `pnpm build && pnpm lint && pnpm test`
Expected: all PASS, test count unchanged.
Run: `grep -rnE "as (RoleId|OrganizationId)\b" src/modules/organization/application --include='*.ts' | grep -v -e spec -e test-support`
Expected: no output.

---

### Task 3: String → id conversions through `parseId` / `requireId` (review item 2, part B)

**Files:**
- Modify: `src/shared/domain/id.ts` (add `requireId`)
- Test: `src/shared/domain/id.spec.ts` (create if missing)
- Modify (application, `parseId`, malformed = not found): `organization/application/{update-org-settings,invite-member,update-role,revoke-org-tokens}.use-case.ts`, `organization/application/member-guards.ts:16`, `identity/application/{revoke-user-tokens,get-user-emails,find-user-account,consume-org-invitation}.use-case.ts`
- Modify (verified token claims, `requireId`): `identity/presentation/me-password.controller.ts:52`, `session/presentation/session.controller.ts:193`, `organization/organization-core.module.ts:89`
- Modify (route param, `parseId` → `SessionNotFound`-equivalent outcome of the use case): `session/presentation/me-sessions.controller.ts:84`
- Test: `identity/application/revoke-user-tokens.use-case.spec.ts`, `identity/application/find-user-account.use-case.spec.ts`, `organization/application/organization-management.spec.ts`

**Interfaces:**
- Consumes: `parseId<B>(raw: string): Id<B> | undefined` (exists).
- Produces: `requireId<B extends string>(raw: string): Id<B>` in `shared/domain/id.ts` — returns `parseId(raw)`, throws `InvariantViolation('Malformed id: <raw>')` when undefined.

- [ ] **Step 1: Write the failing tests**

```ts
// id.spec.ts
it('requireId returns the id for a UUID', () => {
  const raw = newId<'User'>();
  expect(requireId<'User'>(raw)).toBe(raw);
});
it('requireId throws InvariantViolation for a malformed id', () => {
  expect(() => requireId<'User'>('nope')).toThrow(InvariantViolation);
});
// find-user-account.use-case.spec.ts
it('returns undefined for a malformed user id', async () => {
  expect(await useCase.execute({ userId: 'nobody' })).toBeUndefined();
});
// organization-management.spec.ts (UpdateMemberUseCase)
it('returns MemberNotFoundError for a malformed membership id', async () => {
  const result = await updateMember.execute({ ...validInput, membershipId: 'not-a-uuid' });
  expect(result.ok).toBe(false);
  expect(!result.ok && result.error).toBeInstanceOf(MemberNotFoundError);
});
```

Keep the existing `'nobody'` case in `revoke-user-tokens.use-case.spec.ts`; it must stay green.

- [ ] **Step 2: Run to verify the `requireId` tests fail**

Run: `pnpm vitest run --project unit src/shared/domain/id.spec.ts`
Expected: FAIL (`requireId` is not exported).

- [ ] **Step 3: Implement `requireId`, then replace each listed cast**

Application pattern: `const id = parseId<'Organization'>(input.orgId); const org = id && (await this.orgs.findById(id));` and keep the existing not-found branch. Claim pattern: `requireId<'User'>(auth.sub)`.

- [ ] **Step 4: Verify**

Run: `pnpm build && pnpm lint && pnpm test`
Expected: all PASS; test count = baseline + new tests.
Run: `grep -rnE "as (OrganizationId|UserId|RoleId|MembershipId|SessionId)\b" src --include='*.ts' | grep -v -e '\.spec\.ts' -e test-support -e '/infrastructure/'`
Expected: no output.

- [ ] **Step 5: Full suite (needs `docker compose up -d --wait`)**

Run: `pnpm test:int && pnpm test:e2e`
Expected: all PASS.
