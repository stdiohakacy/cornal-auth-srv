import { deviceFingerprint } from './ports.js';
import {
  fakeAccessTokens,
  FakeOrgContexts,
  FakeSecondFactor,
  InMemoryMfaChallenges,
  InMemorySessionRepository,
  sessionIssuer,
} from './session.test-support.js';
import { SecondFactorGate } from './second-factor-gate.js';
import { StartAuthenticatedSessionUseCase } from './start-authenticated-session.use-case.js';

function setup() {
  const sessions = new InMemorySessionRepository();
  const tokens = fakeAccessTokens();
  const secondFactor = new FakeSecondFactor();
  const challenges = new InMemoryMfaChallenges();
  const useCase = new StartAuthenticatedSessionUseCase(
    new SecondFactorGate(
      sessionIssuer({
        sessions,
        orgs: new FakeOrgContexts(),
        accessTokens: tokens.service,
      }),
      secondFactor,
      challenges,
    ),
  );
  const start = () =>
    useCase.execute({
      userId: 'u1',
      tokenVersion: 2,
      amr: ['fed'],
      ip: '1.2.3.4',
      userAgent: 'ua',
      clientType: 'web',
    });
  return { sessions, tokens, secondFactor, challenges, start };
}

describe('StartAuthenticatedSessionUseCase', () => {
  it('not enrolled → tokens whose access claims carry amr fed', async () => {
    const { sessions, tokens, start } = setup();

    const outcome = await start();

    expect(outcome.kind).toBe('tokens');
    expect([...sessions.rows.values()][0]?.snapshot.amr).toEqual(['fed']);
    expect(tokens.issued[0]).toMatchObject({ sub: 'u1', uv: 2, amr: ['fed'] });
  });

  it('enrolled → mfa_challenge holding amr fed and the web fingerprint', async () => {
    const { sessions, secondFactor, challenges, start } = setup();
    secondFactor.enrolled.add('u1');

    const outcome = await start();

    expect(outcome).toEqual({
      kind: 'mfa_challenge',
      challengeId: 'challenge-1',
      expiresInSeconds: 300,
    });
    expect(sessions.rows.size).toBe(0);
    expect(challenges.rows.get('challenge-1')).toMatchObject({
      userId: 'u1',
      tokenVersion: 2,
      amr: ['fed'],
      fingerprint: deviceFingerprint('ua', 'web'),
    });
  });
});
