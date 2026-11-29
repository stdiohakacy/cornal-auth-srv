import type { Clock } from '#src/shared/application/ports.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import { FEDERATION_POLICY } from '../domain/federation-policy.js';
import {
  ProviderDisabledError,
  ReauthRequiredError,
} from '../domain/federation.errors.js';
import type {
  OidcIntent,
  OidcProvider,
  OidcSecrets,
  OidcStateStore,
} from './ports.js';

/**
 * First leg of Authorization Code + PKCE (SD§3.5): fresh state, nonce and verifier in Redis for
 * 10 minutes, bound to the browser by `binding` (the caller puts it in an HttpOnly cookie).
 */
export class StartGoogleAuthorizationUseCase {
  constructor(
    private readonly provider: OidcProvider,
    private readonly states: OidcStateStore,
    private readonly secrets: OidcSecrets,
    private readonly clock: Clock,
  ) {}

  async execute(input: {
    intent: OidcIntent;
    /** Linking only: when the current session signed in (step-up). */
    authTime?: Date;
  }): Promise<
    Result<
      { authorizationUrl: string; binding: string },
      ProviderDisabledError | ReauthRequiredError
    >
  > {
    if (!this.provider.enabled) return err(new ProviderDisabledError());
    if (
      input.intent.kind === 'link' &&
      (input.authTime === undefined ||
        this.clock.now().getTime() - input.authTime.getTime() >
          FEDERATION_POLICY.linkMaxAuthAgeMs)
    )
      return err(new ReauthRequiredError());

    const state = this.secrets.random();
    const nonce = this.secrets.random();
    const codeVerifier = this.secrets.random();
    const binding = this.secrets.random();
    await this.states.save(
      state,
      {
        nonce,
        codeVerifier,
        bindingHash: this.secrets.hash(binding),
        intent: input.intent,
      },
      FEDERATION_POLICY.stateTtlMs,
    );
    return ok({
      authorizationUrl: this.provider.authorizationUrl({
        state,
        nonce,
        codeChallenge: this.secrets.challengeOf(codeVerifier),
      }),
      binding,
    });
  }
}
