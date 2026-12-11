import type { IssuedTokens } from './issued-tokens.js';
import {
  type ClientType,
  deviceFingerprint,
  type MfaChallengeStore,
  type SecondFactor,
} from './ports.js';
import type { SessionIssuer, StartSessionInput } from './session-issuer.js';

export type LoginOutcome =
  | { readonly kind: 'tokens'; readonly tokens: IssuedTokens }
  | {
      readonly kind: 'mfa_challenge';
      readonly challengeId: string;
      readonly expiresInSeconds: number;
    };

/**
 * After the first factor (password or federated sign-in): users with a confirmed second factor get
 * a short-lived challenge (finished by VerifyMfaChallengeUseCase), everyone else a session at once.
 */
export class SecondFactorGate {
  constructor(
    private readonly issuer: SessionIssuer,
    private readonly secondFactor: SecondFactor,
    private readonly challenges: MfaChallengeStore,
  ) {}

  async begin(
    input: StartSessionInput & { readonly clientType: ClientType },
  ): Promise<LoginOutcome> {
    if (await this.secondFactor.isEnrolled(input.userId)) {
      const challenge = await this.challenges.create({
        userId: input.userId,
        tokenVersion: input.tokenVersion,
        amr: input.amr,
        fingerprint: deviceFingerprint(input.userAgent, input.clientType),
      });
      return { kind: 'mfa_challenge', ...challenge };
    }
    return {
      kind: 'tokens',
      tokens: await this.issuer.start({
        userId: input.userId,
        tokenVersion: input.tokenVersion,
        amr: input.amr,
        ip: input.ip,
        userAgent: input.userAgent,
      }),
    };
  }
}
