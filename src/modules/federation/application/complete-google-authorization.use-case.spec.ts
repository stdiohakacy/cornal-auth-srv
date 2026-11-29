import { RecordingAuditRecorder } from '#src/shared/application/audit.test-support.js';
import {
  AlreadyLinkedError,
  ExternalIdentityTakenError,
  FederatedAccountExistsError,
  FederatedAuthenticationFailedError,
  FederatedEmailUnverifiedError,
  OidcStateInvalidError,
  ProviderDisabledError,
} from '../domain/federation.errors.js';
import { FederatedIdentity } from '../domain/federated-identity.js';
import { CompleteGoogleAuthorizationUseCase } from './complete-google-authorization.use-case.js';
import {
  clockAt,
  FakeOidcProvider,
  FakeSessionStarter,
  FakeUserAccounts,
  InMemoryFederatedIdentities,
  InMemoryOidcStates,
  NOW,
  passthroughUow,
  sequentialSecrets,
} from './federation.test-support.js';
import type { OidcIntent } from './ports.js';

const CLIENT = { ip: '1.2.3.4', userAgent: 'ua' };

function setup() {
  const provider = new FakeOidcProvider();
  const states = new InMemoryOidcStates();
  const identities = new InMemoryFederatedIdentities();
  const accounts = new FakeUserAccounts();
  const sessions = new FakeSessionStarter();
  const audit = new RecordingAuditRecorder();
  const useCase = new CompleteGoogleAuthorizationUseCase(
    provider,
    states,
    sequentialSecrets(),
    identities,
    accounts,
    sessions,
    passthroughUow,
    clockAt(NOW),
    audit,
  );
  const begin = (intent: OidcIntent = { kind: 'login' }) =>
    states.save('st', {
      nonce: 'n',
      codeVerifier: 'v',
      bindingHash: 'sha256(bind)',
      intent,
    });
  const complete = (
    over: Partial<Parameters<typeof useCase.execute>[0]> = {},
  ) =>
    useCase.execute({
      state: 'st',
      code: 'code-1',
      providerError: undefined,
      binding: 'bind',
      ...CLIENT,
      ...over,
    });
  const existing = (userId: string, subject = 'g-1') =>
    identities.save(
      FederatedIdentity.link({
        userId,
        provider: 'google',
        subject,
        email: 'a@b.co',
        emailVerified: true,
        auto: false,
        now: NOW,
      }),
    );
  return {
    provider,
    states,
    identities,
    accounts,
    sessions,
    audit,
    begin,
    complete,
    existing,
  };
}

const errorOf = (result: { ok: boolean; error?: unknown }) =>
  result.ok ? undefined : result.error;

describe('CompleteGoogleAuthorizationUseCase', () => {
  describe('login', () => {
    it('known subject → signed_in with amr fed, lastUsedAt updated', async () => {
      const t = setup();
      const user = t.accounts.add({ email: 'a@b.co', tokenVersion: 3 });
      await t.existing(user.userId);
      t.identities.events.length = 0;
      await t.begin();

      const result = await t.complete();

      expect(result).toMatchObject({
        ok: true,
        value: { kind: 'signed_in', outcome: { kind: 'tokens' } },
      });
      expect(t.sessions.started).toEqual([
        { userId: user.userId, tokenVersion: 3, amr: ['fed'], ...CLIENT },
      ]);
      expect(t.provider.exchanges).toEqual([
        { code: 'code-1', codeVerifier: 'v', nonce: 'n' },
      ]);
      const [identity] = t.identities.rows.values();
      expect(identity?.snapshot.lastUsedAt).toEqual(NOW);
      expect(t.identities.events).toEqual([]);
    });

    it('known subject but the user cannot sign in → AuthenticationFailed', async () => {
      const t = setup();
      const user = t.accounts.add({ email: 'a@b.co', canAuthenticate: false });
      await t.existing(user.userId);
      await t.begin();

      expect(errorOf(await t.complete())).toBeInstanceOf(
        FederatedAuthenticationFailedError,
      );
      expect(t.sessions.started).toEqual([]);
    });

    it('both verified → auto-link (auto event) + signed_in', async () => {
      const t = setup();
      const user = t.accounts.add({ email: 'a@b.co' });
      await t.begin();

      const result = await t.complete();

      expect(result.ok).toBe(true);
      const [identity] = t.identities.rows.values();
      expect(identity?.userId).toBe(user.userId);
      expect(t.identities.events).toEqual(['federation.identity.linked']);
      expect(t.sessions.started[0]?.userId).toBe(user.userId);
    });

    it('matches the email case-insensitively', async () => {
      const t = setup();
      const user = t.accounts.add({ email: 'alice@example.com' });
      t.provider.profile = {
        subject: 'g-9',
        email: 'Alice@Example.com',
        emailVerified: true,
      };
      await t.begin();

      await t.complete();

      expect(t.sessions.started[0]?.userId).toBe(user.userId);
    });

    it('Google unverified + local match → AccountExists, no identity', async () => {
      const t = setup();
      t.accounts.add({ email: 'a@b.co' });
      t.provider.profile = {
        subject: 'g-1',
        email: 'a@b.co',
        emailVerified: false,
      };
      await t.begin();

      expect(errorOf(await t.complete())).toBeInstanceOf(
        FederatedAccountExistsError,
      );
      expect(t.identities.rows.size).toBe(0);
    });

    it('local unverified + Google verified → AccountExists', async () => {
      const t = setup();
      t.accounts.add({ email: 'a@b.co', emailVerified: false });
      await t.begin();

      expect(errorOf(await t.complete())).toBeInstanceOf(
        FederatedAccountExistsError,
      );
      expect(t.identities.rows.size).toBe(0);
    });

    it('no match + verified → new federated user and its identity', async () => {
      const t = setup();
      await t.begin();

      const result = await t.complete();

      expect(result.ok).toBe(true);
      const [account] = t.accounts.accounts.values();
      expect(account).toMatchObject({ email: 'a@b.co', hasPassword: false });
      const [identity] = t.identities.rows.values();
      expect(identity?.userId).toBe(account?.userId);
      expect(t.sessions.started[0]?.userId).toBe(account?.userId);
    });

    it('no match + unverified or no email → EmailUnverified, no user', async () => {
      for (const profile of [
        { subject: 'g-1', email: 'a@b.co', emailVerified: false },
        { subject: 'g-1', email: null, emailVerified: false },
      ]) {
        const t = setup();
        t.provider.profile = profile;
        await t.begin();

        expect(errorOf(await t.complete())).toBeInstanceOf(
          FederatedEmailUnverifiedError,
        );
        expect(t.accounts.accounts.size).toBe(0);
      }
    });

    it('MFA-enrolled user → mfa_challenge outcome', async () => {
      const t = setup();
      const user = t.accounts.add({ email: 'a@b.co' });
      t.sessions.mfaUsers.add(user.userId);
      await t.begin();

      expect(await t.complete()).toEqual({
        ok: true,
        value: {
          kind: 'signed_in',
          outcome: {
            kind: 'mfa_challenge',
            challengeId: 'challenge-1',
            expiresInSeconds: 300,
          },
        },
      });
    });

    it('losing the insert race → AuthenticationFailed', async () => {
      const t = setup();
      t.accounts.add({ email: 'a@b.co' });
      t.identities.failNextInsert = true;
      await t.begin();

      expect(errorOf(await t.complete())).toBeInstanceOf(
        FederatedAuthenticationFailedError,
      );
      expect(t.sessions.started).toEqual([]);
    });
  });

  describe('state and provider checks', () => {
    it('binding mismatch → StateInvalid, and the state is gone', async () => {
      const t = setup();
      await t.begin();

      expect(errorOf(await t.complete({ binding: 'other' }))).toBeInstanceOf(
        OidcStateInvalidError,
      );
      expect(t.states.rows.size).toBe(0);
      expect(errorOf(await t.complete())).toBeInstanceOf(OidcStateInvalidError);
      expect(t.provider.exchanges).toEqual([]);
    });

    it('missing binding cookie or unknown state → StateInvalid', async () => {
      const t = setup();
      await t.begin();

      expect(errorOf(await t.complete({ binding: undefined }))).toBeInstanceOf(
        OidcStateInvalidError,
      );
      expect(errorOf(await t.complete({ state: 'nope' }))).toBeInstanceOf(
        OidcStateInvalidError,
      );
      expect(errorOf(await t.complete({ state: undefined }))).toBeInstanceOf(
        OidcStateInvalidError,
      );
    });

    it('provider error param → AuthenticationFailed without exchange; state consumed', async () => {
      const t = setup();
      await t.begin();

      const result = await t.complete({
        providerError: 'access_denied',
        code: undefined,
      });

      expect(errorOf(result)).toBeInstanceOf(
        FederatedAuthenticationFailedError,
      );
      expect(t.provider.exchanges).toEqual([]);
      expect(t.states.rows.size).toBe(0);
    });

    it('exchange failure → AuthenticationFailed', async () => {
      const t = setup();
      t.provider.profile = undefined;
      await t.begin();

      expect(errorOf(await t.complete())).toBeInstanceOf(
        FederatedAuthenticationFailedError,
      );
    });

    it('disabled → ProviderDisabled', async () => {
      const t = setup();
      t.provider.enabled = false;

      expect(errorOf(await t.complete())).toBeInstanceOf(ProviderDisabledError);
    });
  });

  describe('audit', () => {
    it('AccountExists on login records a federated login_failed with the matched user', async () => {
      const t = setup();
      const user = t.accounts.add({ email: 'a@b.co', emailVerified: false });
      await t.begin();

      await t.complete();

      expect(t.audit.entries).toEqual([
        {
          action: 'session.login_failed',
          outcome: 'failure',
          subjectUserId: user.userId,
          metadata: {
            reason: 'federated',
            code: 'FEDERATION.ACCOUNT_EXISTS',
          },
        },
      ]);
    });

    it('a known subject that cannot sign in is attributed to its user', async () => {
      const t = setup();
      const user = t.accounts.add({ email: 'a@b.co', canAuthenticate: false });
      await t.existing(user.userId);
      await t.begin();

      await t.complete();

      expect(t.audit.entries).toMatchObject([
        { subjectUserId: user.userId, metadata: { reason: 'federated' } },
      ]);
    });

    it('StateInvalid records nothing', async () => {
      const t = setup();

      await t.complete({ state: 'nope' });

      expect(t.audit.entries).toEqual([]);
    });

    it('a successful sign-in and a link failure record nothing', async () => {
      const t = setup();
      t.accounts.add({ email: 'a@b.co' });
      await t.begin();
      await t.complete();
      const other = t.accounts.add({ email: 'x@b.co' });
      await t.begin({ kind: 'link', userId: other.userId });
      await t.complete();

      expect(t.audit.entries).toEqual([]);
    });
  });

  describe('link from settings', () => {
    it('links the Google account to that user without an email match', async () => {
      const t = setup();
      const user = t.accounts.add({ email: 'me@corp.co' });
      await t.begin({ kind: 'link', userId: user.userId });

      expect(await t.complete()).toEqual({
        ok: true,
        value: { kind: 'linked' },
      });
      const [identity] = t.identities.rows.values();
      expect(identity?.userId).toBe(user.userId);
      expect(t.identities.events).toEqual(['federation.identity.linked']);
      expect(t.sessions.started).toEqual([]);
    });

    it('works even when the Google email is unverified (the user proved the account)', async () => {
      const t = setup();
      const user = t.accounts.add({ email: 'a@b.co', emailVerified: false });
      t.provider.profile = {
        subject: 'g-1',
        email: 'a@b.co',
        emailVerified: false,
      };
      await t.begin({ kind: 'link', userId: user.userId });

      expect((await t.complete()).ok).toBe(true);
    });

    it('subject owned by another user → IdentityTaken', async () => {
      const t = setup();
      const other = t.accounts.add({ email: 'x@b.co' });
      const user = t.accounts.add({ email: 'me@b.co' });
      await t.existing(other.userId);
      await t.begin({ kind: 'link', userId: user.userId });

      expect(errorOf(await t.complete())).toBeInstanceOf(
        ExternalIdentityTakenError,
      );
    });

    it('already linked to the same user → linked (idempotent)', async () => {
      const t = setup();
      const user = t.accounts.add({ email: 'me@b.co' });
      await t.existing(user.userId);
      await t.begin({ kind: 'link', userId: user.userId });

      expect(await t.complete()).toEqual({
        ok: true,
        value: { kind: 'linked' },
      });
      expect(t.identities.rows.size).toBe(1);
    });

    it('user already has another Google account → AlreadyLinked', async () => {
      const t = setup();
      const user = t.accounts.add({ email: 'me@b.co' });
      await t.existing(user.userId, 'g-other');
      await t.begin({ kind: 'link', userId: user.userId });

      expect(errorOf(await t.complete())).toBeInstanceOf(AlreadyLinkedError);
    });
  });
});
