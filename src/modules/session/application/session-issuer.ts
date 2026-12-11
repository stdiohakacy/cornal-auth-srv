import type { Clock, UnitOfWork } from '#src/shared/application/ports.js';
import { ok } from '#src/shared/domain/result.js';
import { Session } from '../domain/session.js';
import {
  absoluteTtlMs,
  idleTtlMs,
  type IssuedTokens,
  issueTokenPair,
  type SessionTtl,
} from './issued-tokens.js';
import {
  type AccessTokenService,
  orgAllowedFor,
  type OrgContextReader,
  type RefreshTokenFactory,
  type SessionRepository,
} from './ports.js';

export type StartSessionInput = {
  readonly userId: string;
  readonly tokenVersion: number;
  readonly amr: readonly string[];
  readonly ip: string | null;
  readonly userAgent: string | null;
};

/**
 * Starts a refresh family once authentication is complete (password, or password + second factor),
 * scoped to the user's default organization when this `amr` may use it.
 */
export class SessionIssuer {
  constructor(
    private readonly sessions: SessionRepository,
    private readonly refreshTokens: RefreshTokenFactory,
    private readonly accessTokens: AccessTokenService,
    private readonly orgs: OrgContextReader,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly ttl: SessionTtl,
  ) {}

  async start(input: StartSessionInput): Promise<IssuedTokens> {
    const preferred = await this.sessions.lastActiveOrgOf(input.userId);
    const candidate = await this.orgs.defaultFor(input.userId, preferred);
    const org =
      candidate && orgAllowedFor(candidate, input.amr) ? candidate : undefined;

    const now = this.clock.now();
    const { secret, hash } = this.refreshTokens.newSecret();
    const session = Session.start({
      userId: input.userId,
      refreshHash: hash,
      now,
      idleTtlMs: idleTtlMs(this.ttl),
      absoluteTtlMs: absoluteTtlMs(this.ttl),
      amr: input.amr,
      ip: input.ip,
      userAgent: input.userAgent,
      activeOrgId: org?.orgId ?? null,
    });
    await this.uow.run(async () => {
      await this.sessions.save(session);
      return ok(undefined);
    });

    return issueTokenPair(
      { access: this.accessTokens, refresh: this.refreshTokens },
      { session, tokenVersion: input.tokenVersion, org, secret, now },
    );
  }
}
