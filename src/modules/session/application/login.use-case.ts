import type { Clock, UnitOfWork } from '#src/shared/application/ports.js';
import type { DomainError } from '#src/shared/domain/domain-error.js';
import { ok, type Result } from '#src/shared/domain/result.js';
import { beginSession, type LoginOutcome } from './begin-session.js';
import type { SessionTtl } from './issued-tokens.js';
import {
  type AccessTokenService,
  type ClientType,
  type CredentialsVerifier,
  type MfaChallengeStore,
  type OrgContextReader,
  type RefreshTokenFactory,
  type SecondFactor,
  type SessionRepository,
} from './ports.js';

const AMR = ['pwd'] as const;

export type { LoginOutcome } from './begin-session.js';

/**
 * Password login. Credential checks (rate limit, lockout, Argon2 gate, dummy hash) live in
 * identity's façade; the MFA branch and session start are `beginSession`.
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

    return ok(
      await beginSession(
        {
          sessions: this.sessions,
          refreshTokens: this.refreshTokens,
          accessTokens: this.accessTokens,
          orgs: this.orgs,
          uow: this.uow,
          clock: this.clock,
          ttl: this.ttl,
          secondFactor: this.secondFactor,
          challenges: this.challenges,
        },
        {
          userId,
          tokenVersion,
          amr: AMR,
          ip: input.ip,
          userAgent: input.userAgent,
          clientType: input.clientType,
        },
      ),
    );
  }
}
