import type { Clock, UnitOfWork } from '#src/shared/application/ports.js';
import { beginSession, type LoginOutcome } from './begin-session.js';
import type { SessionTtl } from './issued-tokens.js';
import type {
  AccessTokenService,
  ClientType,
  MfaChallengeStore,
  OrgContextReader,
  RefreshTokenFactory,
  SecondFactor,
  SessionRepository,
} from './ports.js';

/**
 * Façade for modules that authenticate the first factor themselves (federation): same MFA branch
 * and session start as a password login, with the caller's `amr`.
 */
export class StartAuthenticatedSessionUseCase {
  constructor(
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

  execute(input: {
    userId: string;
    tokenVersion: number;
    amr: readonly string[];
    ip: string | null;
    userAgent: string | null;
    clientType: ClientType;
  }): Promise<LoginOutcome> {
    return beginSession(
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
      input,
    );
  }
}
