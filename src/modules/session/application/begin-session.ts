import type { IssuedTokens } from './issued-tokens.js';
import {
  type ClientType,
  deviceFingerprint,
  type MfaChallengeStore,
  type SecondFactor,
} from './ports.js';
import { startSession, type StartSessionDeps } from './start-session.js';

export type LoginOutcome =
  | { readonly kind: 'tokens'; readonly tokens: IssuedTokens }
  | {
      readonly kind: 'mfa_challenge';
      readonly challengeId: string;
      readonly expiresInSeconds: number;
    };

export type BeginSessionDeps = StartSessionDeps & {
  readonly secondFactor: SecondFactor;
  readonly challenges: MfaChallengeStore;
};

/**
 * After the first factor (password or federated sign-in): users with a confirmed second factor get
 * a short-lived challenge (finished by VerifyMfaChallengeUseCase), everyone else a session at once.
 */
export async function beginSession(
  deps: BeginSessionDeps,
  input: {
    readonly userId: string;
    readonly tokenVersion: number;
    readonly amr: readonly string[];
    readonly ip: string | null;
    readonly userAgent: string | null;
    readonly clientType: ClientType;
  },
): Promise<LoginOutcome> {
  if (await deps.secondFactor.isEnrolled(input.userId)) {
    const challenge = await deps.challenges.create({
      userId: input.userId,
      tokenVersion: input.tokenVersion,
      amr: input.amr,
      fingerprint: deviceFingerprint(input.userAgent, input.clientType),
    });
    return { kind: 'mfa_challenge', ...challenge };
  }
  return {
    kind: 'tokens',
    tokens: await startSession(deps, {
      userId: input.userId,
      tokenVersion: input.tokenVersion,
      amr: input.amr,
      ip: input.ip,
      userAgent: input.userAgent,
    }),
  };
}
