import type {
  Clock,
  RevocationIssuer,
  UnitOfWork,
} from '#src/shared/application/ports.js';
import { ConcurrencyConflictError } from '#src/shared/domain/concurrency-conflict.error.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import type { Session, SessionId } from '../domain/session.js';
import {
  RefreshConflictError,
  SessionInvalidError,
} from '../domain/session.errors.js';
import {
  idleTtlMs,
  type IssuedTokens,
  issueTokenPair,
  type SessionGrant,
  type SessionTtl,
} from './issued-tokens.js';
import {
  type AccessTokenService,
  type OrgContext,
  orgAllowedFor,
  type OrgContextReader,
  type RefreshTokenFactory,
  type SessionRepository,
  type UserAuthStateReader,
} from './ports.js';
import { issueSessionRevocation } from './revoke-and-save.js';

type Outcome =
  | (SessionGrant & { readonly kind: 'rotated'; readonly secret: string })
  | { readonly kind: 'invalid' }
  | { readonly kind: 'conflict' };

type RotationInput = {
  readonly sessionId: SessionId;
  readonly hash: string;
  readonly now: Date;
  readonly ip: string | null;
  readonly userAgent: string | null;
};

/**
 * Refresh-token rotation. Also recomputes the organization context, so role changes reach the
 * token within one refresh. Revocations (reuse detected, user no longer allowed) are COMMITTED:
 * the transaction returns ok and the error is produced afterwards — an err() would roll them back.
 */
export class RefreshSessionUseCase {
  constructor(
    private readonly authState: UserAuthStateReader,
    private readonly sessions: SessionRepository,
    private readonly refreshTokens: RefreshTokenFactory,
    private readonly accessTokens: AccessTokenService,
    private readonly orgs: OrgContextReader,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly ttl: SessionTtl,
    private readonly revocations: RevocationIssuer,
  ) {}

  async execute(input: {
    refreshToken: string;
    ip: string | null;
    userAgent: string | null;
  }): Promise<
    Result<IssuedTokens, SessionInvalidError | RefreshConflictError>
  > {
    const parsed = this.refreshTokens.parse(input.refreshToken);
    if (!parsed) return err(new SessionInvalidError());
    const now = this.clock.now();

    const outcome = await this.rotateCommitted({ ...input, ...parsed, now });
    if (outcome.kind === 'conflict') return err(new RefreshConflictError());
    if (outcome.kind === 'invalid') return err(new SessionInvalidError());
    return ok(
      await issueTokenPair(
        { access: this.accessTokens, refresh: this.refreshTokens },
        { ...outcome, now },
      ),
    );
  }

  /** The transactional part; a lost optimistic-lock race reads as a conflict. */
  private async rotateCommitted(input: RotationInput): Promise<Outcome> {
    try {
      const result = await this.uow.run(
        async (): Promise<Result<Outcome, never>> =>
          ok(await this.rotate(input)),
      );
      if (!result.ok) return result.error; // never: the work only returns ok
      return result.value;
    } catch (error) {
      if (error instanceof ConcurrencyConflictError)
        return { kind: 'conflict' };
      throw error;
    }
  }

  private async rotate(input: RotationInput): Promise<Outcome> {
    const session = await this.sessions.findById(input.sessionId);
    if (!session) return { kind: 'invalid' };

    const state = await this.authState.get(session.userId);
    if (!state?.canAuthenticate) {
      if (session.revoke('user_inactive', input.now))
        await issueSessionRevocation(
          this.revocations,
          session,
          'user_inactive',
        );
      await this.saveIfChanged(session);
      return { kind: 'invalid' };
    }

    const wasRevoked = session.snapshot.revokedAt !== null;
    const next = this.refreshTokens.newSecret();
    const rotated = session.rotate({
      presentedHash: input.hash,
      nextHash: next.hash,
      now: input.now,
      idleTtlMs: idleTtlMs(this.ttl),
      ip: input.ip,
      userAgent: input.userAgent,
    });
    if (!rotated.ok) {
      if (!wasRevoked && session.snapshot.revokedAt !== null)
        await issueSessionRevocation(
          this.revocations,
          session,
          'reuse_detected',
        );
      await this.saveIfChanged(session); // persists a reuse revocation
      return {
        kind:
          rotated.error instanceof RefreshConflictError
            ? 'conflict'
            : 'invalid',
      };
    }

    const org = await this.currentOrg(session);
    if (!org) session.selectOrganization(null);
    await this.sessions.save(session);
    return {
      kind: 'rotated',
      session,
      secret: next.secret,
      tokenVersion: state.tokenVersion,
      org,
    };
  }

  /** Still a member, and allowed by the org's MFA policy? Otherwise the session drops the org. */
  private async currentOrg(session: Session): Promise<OrgContext | undefined> {
    const orgId = session.snapshot.activeOrgId;
    if (orgId === null) return undefined;
    const context = await this.orgs.contextFor(session.userId, orgId);
    return context && orgAllowedFor(context, session.snapshot.amr)
      ? context
      : undefined;
  }

  /** Domain operations that change state also raise events; nothing raised ⇒ nothing to write. */
  private async saveIfChanged(session: Session): Promise<void> {
    if (session.pendingEvents.length > 0) await this.sessions.save(session);
  }
}
