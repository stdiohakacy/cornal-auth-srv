import { LoginUseCase } from './login.use-case.js';
import { SecondFactorGate } from './second-factor-gate.js';
import {
  fakeAccessTokens,
  FakeCredentials,
  FakeOrgContexts,
  FakeSecondFactor,
  InMemoryMfaChallenges,
  ORG_CONTEXT,
  InMemorySessionRepository,
  NOW,
  sessionIssuer,
  TTL,
} from './session.test-support.js';

function setup() {
  const credentials = new FakeCredentials();
  credentials.users.set('a@b.co', {
    password: 'pw-correct-horse',
    user: { userId: 'u1', tokenVersion: 4 },
  });
  const sessions = new InMemorySessionRepository();
  const tokens = fakeAccessTokens();
  const orgs = new FakeOrgContexts();
  const secondFactor = new FakeSecondFactor();
  const challenges = new InMemoryMfaChallenges();
  const useCase = new LoginUseCase(
    credentials,
    new SecondFactorGate(
      sessionIssuer({ sessions, orgs, accessTokens: tokens.service }),
      secondFactor,
      challenges,
    ),
  );
  return { sessions, tokens, orgs, useCase, secondFactor, challenges };
}

describe('LoginUseCase', () => {
  it('issues access + refresh, saves session with amr pwd and uv', async () => {
    const { sessions, tokens, useCase } = setup();

    const result = await useCase.execute({
      email: 'a@b.co',
      password: 'pw-correct-horse',
      ip: '1.2.3.4',
      userAgent: 'ua',
      clientType: 'web',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [session] = [...sessions.rows.values()];
    expect(session?.snapshot).toMatchObject({
      userId: 'u1',
      refreshHash: 'hash:secret-1',
      amr: ['pwd'],
      ip: '1.2.3.4',
    });
    expect(result.value).toEqual({
      kind: 'tokens',
      tokens: {
        accessToken: `access:${session?.id}:4`,
        expiresIn: 600,
        refreshToken: `${session?.id}.secret-1`,
        refreshMaxAgeSeconds: TTL.idleSeconds,
      },
    });
    expect(tokens.issued[0]).toMatchObject({
      sub: 'u1',
      uv: 4,
      amr: ['pwd'],
      authTime: NOW,
    });
  });

  it('invalid credentials pass through, nothing saved', async () => {
    const { sessions, useCase } = setup();

    const result = await useCase.execute({
      email: 'a@b.co',
      password: 'wrong',
      ip: null,
      userAgent: null,
      clientType: 'web',
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY.INVALID_CREDENTIALS' },
    });
    expect(sessions.rows.size).toBe(0);
  });

  it('puts the default org (most recent or only membership) into the token and the session', async () => {
    const { sessions, tokens, orgs, useCase } = setup();
    orgs.defaults.set('u1', ORG_CONTEXT);

    const result = await useCase.execute({
      email: 'a@b.co',
      password: 'pw-correct-horse',
      ip: null,
      userAgent: null,
      clientType: 'web',
    });

    expect(result.ok).toBe(true);
    const { mfaRequired: _ignored, ...claims } = ORG_CONTEXT;
    expect(tokens.issued[0]?.org).toEqual(claims);
    expect([...sessions.rows.values()][0]?.snapshot.activeOrgId).toBe('org-1');
  });

  it('skips a default org that requires MFA when the login used only a password', async () => {
    const { tokens, orgs, useCase } = setup();
    orgs.defaults.set('u1', { ...ORG_CONTEXT, mfaRequired: true });

    await useCase.execute({
      email: 'a@b.co',
      password: 'pw-correct-horse',
      ip: null,
      userAgent: null,
      clientType: 'web',
    });

    expect(tokens.issued[0]?.org).toBeUndefined();
  });

  it('login with MFA returns a challenge and starts no session', async () => {
    const { sessions, tokens, useCase, secondFactor, challenges } = setup();
    secondFactor.enrolled.add('u1');

    const result = await useCase.execute({
      email: 'a@b.co',
      password: 'pw-correct-horse',
      ip: null,
      userAgent: 'ua',
      clientType: 'mobile',
    });

    expect(result).toEqual({
      ok: true,
      value: {
        kind: 'mfa_challenge',
        challengeId: 'challenge-1',
        expiresInSeconds: 300,
      },
    });
    expect(sessions.rows.size).toBe(0);
    expect(tokens.issued).toEqual([]);
    expect(challenges.rows.get('challenge-1')).toMatchObject({
      userId: 'u1',
      tokenVersion: 4,
      amr: ['pwd'],
      attempts: 0,
    });
  });
});
