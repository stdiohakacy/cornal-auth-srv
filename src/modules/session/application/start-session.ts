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

export type StartSessionDeps = {
  readonly sessions: SessionRepository;
  readonly refreshTokens: RefreshTokenFactory;
  readonly accessTokens: AccessTokenService;
  readonly orgs: OrgContextReader;
  readonly uow: UnitOfWork;
  readonly clock: Clock;
  readonly ttl: SessionTtl;
};

/**
 * Starts a refresh family once authentication is complete (password, or password + second factor),
 * scoped to the user's default organization when this `amr` may use it.
 */
export async function startSession(
  deps: StartSessionDeps,
  input: {
    readonly userId: string;
    readonly tokenVersion: number;
    readonly amr: readonly string[];
    readonly ip: string | null;
    readonly userAgent: string | null;
  },
): Promise<IssuedTokens> {
  const preferred = await deps.sessions.lastActiveOrgOf(input.userId);
  const candidate = await deps.orgs.defaultFor(input.userId, preferred);
  const org =
    candidate && orgAllowedFor(candidate, input.amr) ? candidate : undefined;

  const now = deps.clock.now();
  const { secret, hash } = deps.refreshTokens.newSecret();
  const session = Session.start({
    userId: input.userId,
    refreshHash: hash,
    now,
    idleTtlMs: idleTtlMs(deps.ttl),
    absoluteTtlMs: absoluteTtlMs(deps.ttl),
    amr: input.amr,
    ip: input.ip,
    userAgent: input.userAgent,
    activeOrgId: org?.orgId ?? null,
  });
  await deps.uow.run(async () => {
    await deps.sessions.save(session);
    return ok(undefined);
  });

  return issueTokenPair(
    { access: deps.accessTokens, refresh: deps.refreshTokens },
    { session, tokenVersion: input.tokenVersion, org, secret, now },
  );
}
