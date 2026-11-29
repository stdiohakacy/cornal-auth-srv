import { minutes } from '#src/shared/domain/duration.js';
import {
  ProviderDisabledError,
  ReauthRequiredError,
} from '../domain/federation.errors.js';
import {
  clockAt,
  FakeOidcProvider,
  InMemoryOidcStates,
  NOW,
  sequentialSecrets,
} from './federation.test-support.js';
import { StartGoogleAuthorizationUseCase } from './start-google-authorization.use-case.js';

function setup() {
  const provider = new FakeOidcProvider();
  const states = new InMemoryOidcStates();
  const useCase = new StartGoogleAuthorizationUseCase(
    provider,
    states,
    sequentialSecrets(),
    clockAt(NOW),
  );
  return { provider, states, useCase };
}

describe('StartGoogleAuthorizationUseCase', () => {
  it('login: url carries the S256 challenge; state, nonce, verifier and binding hash are saved', async () => {
    const { states, useCase } = setup();

    const result = await useCase.execute({ intent: { kind: 'login' } });

    // random() order: state r1, nonce r2, verifier r3, binding r4
    expect(result).toEqual({
      ok: true,
      value: {
        authorizationUrl:
          'https://google.test/auth?state=r1&nonce=r2&code_challenge=S256(r3)',
        binding: 'r4',
      },
    });
    expect(states.rows.get('r1')).toEqual({
      nonce: 'r2',
      codeVerifier: 'r3',
      bindingHash: 'sha256(r4)',
      intent: { kind: 'login' },
    });
  });

  it('link with a sign-in 10 minutes old is allowed', async () => {
    const { useCase } = setup();

    const result = await useCase.execute({
      intent: { kind: 'link', userId: 'u1' },
      authTime: new Date(NOW.getTime() - minutes(10)),
    });

    expect(result.ok).toBe(true);
  });

  it('link with auth_time 11 min ago → ReauthRequired, nothing saved', async () => {
    const { states, useCase } = setup();

    const result = await useCase.execute({
      intent: { kind: 'link', userId: 'u1' },
      authTime: new Date(NOW.getTime() - minutes(11)),
    });

    expect(!result.ok && result.error).toBeInstanceOf(ReauthRequiredError);
    expect(states.rows.size).toBe(0);
  });

  it('disabled → ProviderDisabled', async () => {
    const { provider, useCase } = setup();
    provider.enabled = false;

    const result = await useCase.execute({ intent: { kind: 'login' } });

    expect(!result.ok && result.error).toBeInstanceOf(ProviderDisabledError);
  });
});
