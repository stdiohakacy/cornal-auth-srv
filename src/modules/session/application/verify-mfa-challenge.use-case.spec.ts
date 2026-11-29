import { RecordingAuditRecorder } from '#src/shared/application/audit.test-support.js';
import { deviceFingerprint } from './ports.js';
import {
  clockAt,
  fakeAccessTokens,
  FakeAuthState,
  FakeOrgContexts,
  FakeSecondFactor,
  InMemoryMfaChallenges,
  InMemorySessionRepository,
  NOW,
  ORG_CONTEXT,
  passthroughUow,
  sequentialRefreshTokens,
  TTL,
} from './session.test-support.js';
import { VerifyMfaChallengeUseCase } from './verify-mfa-challenge.use-case.js';

const UA = 'Mozilla/5.0';

async function setup(amr: readonly string[] = ['pwd']) {
  const challenges = new InMemoryMfaChallenges();
  const authState = new FakeAuthState();
  authState.states.set('u1', { tokenVersion: 4, canAuthenticate: true });
  const secondFactor = new FakeSecondFactor();
  secondFactor.enrolled.add('u1');
  const sessions = new InMemorySessionRepository();
  const tokens = fakeAccessTokens();
  const orgs = new FakeOrgContexts();
  const audit = new RecordingAuditRecorder();
  const useCase = new VerifyMfaChallengeUseCase(
    challenges,
    authState,
    secondFactor,
    sessions,
    sequentialRefreshTokens(),
    tokens.service,
    orgs,
    passthroughUow,
    clockAt(NOW),
    TTL,
    audit,
  );
  const { challengeId } = await challenges.create({
    userId: 'u1',
    tokenVersion: 4,
    amr,
    fingerprint: deviceFingerprint(UA, 'web'),
  });
  const verify = (
    input: { code: string } | { recoveryCode: string },
    userAgent = UA,
  ) =>
    useCase.execute({
      challengeId,
      ...input,
      ip: '1.2.3.4',
      userAgent,
      clientType: 'web',
    });
  return {
    challenges,
    authState,
    secondFactor,
    sessions,
    tokens,
    orgs,
    challengeId,
    verify,
    audit,
  };
}

describe('VerifyMfaChallengeUseCase', () => {
  it('verify issues tokens with amr pwd+otp+mfa for TOTP and pwd+mfa for recovery', async () => {
    const totp = await setup();
    const recovery = await setup();

    expect((await totp.verify({ code: '123456' })).ok).toBe(true);
    expect((await recovery.verify({ recoveryCode: 'rec' })).ok).toBe(true);

    expect([...totp.sessions.rows.values()][0]?.snapshot.amr).toEqual([
      'pwd',
      'otp',
      'mfa',
    ]);
    expect(totp.tokens.issued[0]).toMatchObject({
      sub: 'u1',
      uv: 4,
      amr: ['pwd', 'otp', 'mfa'],
    });
    expect([...recovery.sessions.rows.values()][0]?.snapshot.amr).toEqual([
      'pwd',
      'mfa',
    ]);
  });

  it('a federated challenge + TOTP yields amr fed+otp+mfa', async () => {
    const { verify, tokens } = await setup(['fed']);

    expect((await verify({ code: '123456' })).ok).toBe(true);

    expect(tokens.issued[0]).toMatchObject({ amr: ['fed', 'otp', 'mfa'] });
  });

  it('is single use', async () => {
    const t = await setup();

    expect((await t.verify({ code: '123456' })).ok).toBe(true);
    expect(await t.verify({ code: '123456' })).toMatchObject({
      ok: false,
      error: { code: 'MFA.CHALLENGE_INVALID' },
    });
  });

  it('kills the challenge after 5 attempts even for the right code', async () => {
    const t = await setup();
    for (let i = 0; i < 5; i += 1)
      expect(await t.verify({ code: '000000' })).toMatchObject({
        ok: false,
        error: { code: 'MFA.INVALID_CODE' },
      });

    expect(await t.verify({ code: '123456' })).toMatchObject({
      ok: false,
      error: { code: 'MFA.CHALLENGE_INVALID' },
    });
    expect(t.sessions.rows.size).toBe(0);
  });

  it('a wrong code records login_failed mfa_invalid_code for the challenge user', async () => {
    const t = await setup();

    await t.verify({ code: '000000' });

    expect(t.audit.entries).toEqual([
      {
        action: 'session.login_failed',
        outcome: 'failure',
        subjectUserId: 'u1',
        metadata: { reason: 'mfa_invalid_code' },
      },
    ]);
  });

  it('a successful verify records nothing', async () => {
    const t = await setup();

    await t.verify({ code: '123456' });

    expect(t.audit.entries).toEqual([]);
  });

  it('does not consume the challenge on a wrong code', async () => {
    const t = await setup();

    await t.verify({ code: '000000' });
    expect((await t.verify({ code: '123456' })).ok).toBe(true);
  });

  it('refuses a challenge minted before the password changed', async () => {
    const t = await setup();
    t.authState.states.set('u1', { tokenVersion: 5, canAuthenticate: true });

    expect(await t.verify({ code: '123456' })).toMatchObject({
      ok: false,
      error: { code: 'MFA.CHALLENGE_INVALID' },
    });
    expect(t.secondFactor.verified).toBe(0);
    expect(t.challenges.rows.has(t.challengeId)).toBe(false);
  });

  it('refuses a user who can no longer sign in', async () => {
    const t = await setup();
    t.authState.states.set('u1', { tokenVersion: 4, canAuthenticate: false });

    expect(await t.verify({ code: '123456' })).toMatchObject({
      ok: false,
      error: { code: 'MFA.CHALLENGE_INVALID' },
    });
  });

  it('refuses another device', async () => {
    const t = await setup();

    expect(await t.verify({ code: '123456' }, 'curl/8')).toMatchObject({
      ok: false,
      error: { code: 'MFA.CHALLENGE_INVALID' },
    });
  });

  it('scopes the session to an MFA-required default org', async () => {
    const t = await setup();
    t.orgs.defaults.set('u1', { ...ORG_CONTEXT, mfaRequired: true });

    await t.verify({ code: '123456' });

    expect(t.tokens.issued[0]?.org?.orgId).toBe('org-1');
  });
});
