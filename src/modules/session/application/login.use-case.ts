import type { Clock, UnitOfWork } from '#src/shared/application/ports.js';
import type { DomainError } from '#src/shared/domain/domain-error.js';
import { ok, type Result } from '#src/shared/domain/result.js';
import type { IssuedTokens, SessionTtl } from './issued-tokens.js';
import {
  type AccessTokenService,
  type ClientType,
  type CredentialsVerifier,
  deviceFingerprint,
  type MfaChallengeStore,
  type OrgContextReader,
  type RefreshTokenFactory,
  type SecondFactor,
  type SessionRepository,
} from './ports.js';
import { startSession } from './start-session.js';

const AMR = ['pwd'] as const;

export type LoginOutcome =
  | { readonly kind: 'tokens'; readonly tokens: IssuedTokens }
  | {
      readonly kind: 'mfa_challenge';
      readonly challengeId: string;
      readonly expiresInSeconds: number;
    };

/**
 * Password login. Credential checks (rate limit, lockout, Argon2 gate, dummy hash) live in
 * identity's façade. Users with a confirmed second factor get a short-lived challenge instead of
 * tokens (finished by VerifyMfaChallengeUseCase); everyone else gets a session at once.
 */
export class LoginUseCase<E extends DomainError> {
  constructor(
    private readonly credentials: CredentialsVerifier<E>,
    private readonly sessions: SessionRepository,
    private readonly refreshTokens: RefreshTokenFactory,
    private readonly accessTokens: AccessTokenService,
    private readonly orgs: OrgContextReader,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly ttl: SessionTtl,
    private readonly secondFactor: SecondFactor,
    private readonly challenges: MfaChallengeStore,
  ) {}

  async execute(input: {
    email: string;
    password: string;
    ip: string | null;
    userAgent: string | null;
    clientType: ClientType;
  }): Promise<Result<LoginOutcome, E>> {
    const verified = await this.credentials.verify({
      email: input.email,
      password: input.password,
    });
    if (!verified.ok) return verified;
    const { userId, tokenVersion } = verified.value;

    if (await this.secondFactor.isEnrolled(userId)) {
      const challenge = await this.challenges.create({
        userId,
        tokenVersion,
        fingerprint: deviceFingerprint(input.userAgent, input.clientType),
      });
      return ok({ kind: 'mfa_challenge', ...challenge });
    }

    const tokens = await startSession(
      {
        sessions: this.sessions,
        refreshTokens: this.refreshTokens,
        accessTokens: this.accessTokens,
        orgs: this.orgs,
        uow: this.uow,
        clock: this.clock,
        ttl: this.ttl,
      },
      {
        userId,
        tokenVersion,
        amr: AMR,
        ip: input.ip,
        userAgent: input.userAgent,
      },
    );
    return ok({ kind: 'tokens', tokens });
  }
}
