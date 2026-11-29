import type {
  AuditRecorder,
  Clock,
  UnitOfWork,
} from '#src/shared/application/ports.js';
import { MfaErrorCode } from '#src/contracts/error-codes.js';
import type { DomainError } from '#src/shared/domain/domain-error.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import { MfaChallengeInvalidError } from '../domain/session.errors.js';
import type { IssuedTokens, SessionTtl } from './issued-tokens.js';
import {
  type AccessTokenService,
  type ClientType,
  deviceFingerprint,
  type MfaChallengeStore,
  type OrgContextReader,
  type RefreshTokenFactory,
  type SecondFactor,
  type SessionRepository,
  type UserAuthStateReader,
} from './ports.js';
import { startSession } from './start-session.js';

/** RFC 8176: `otp` names the method; `mfa` says a second factor was proven (what MFA orgs check). */
const SECOND_FACTOR_AMR = {
  totp: ['otp', 'mfa'],
  recovery: ['mfa'],
} as const;

/** Second step of an MFA login: the challenge from LoginUseCase plus a TOTP or recovery code. */
export class VerifyMfaChallengeUseCase {
  constructor(
    private readonly challenges: MfaChallengeStore,
    private readonly authState: UserAuthStateReader,
    private readonly secondFactor: SecondFactor,
    private readonly sessions: SessionRepository,
    private readonly refreshTokens: RefreshTokenFactory,
    private readonly accessTokens: AccessTokenService,
    private readonly orgs: OrgContextReader,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly ttl: SessionTtl,
    private readonly audit: AuditRecorder,
  ) {}

  async execute(
    input: {
      challengeId: string;
      ip: string | null;
      userAgent: string | null;
      clientType: ClientType;
    } & (
      | { code: string; recoveryCode?: undefined }
      | { recoveryCode: string; code?: undefined }
    ),
  ): Promise<Result<IssuedTokens, DomainError>> {
    // the attempt is counted here, before any code is checked
    const challenge = await this.challenges.attempt(
      input.challengeId,
      deviceFingerprint(input.userAgent, input.clientType),
    );
    if (challenge === undefined) return err(new MfaChallengeInvalidError());

    const state = await this.authState.get(challenge.userId);
    if (
      state === undefined ||
      !state.canAuthenticate ||
      state.tokenVersion !== challenge.tokenVersion
    ) {
      await this.challenges.consume(input.challengeId);
      return err(new MfaChallengeInvalidError());
    }

    const proof = await this.secondFactor.verify(
      input.code !== undefined
        ? { userId: challenge.userId, code: input.code }
        : { userId: challenge.userId, recoveryCode: input.recoveryCode },
    );
    if (!proof.ok) {
      if (proof.error.code === MfaErrorCode.InvalidCode)
        await this.audit.record({
          action: 'session.login_failed',
          outcome: 'failure',
          subjectUserId: challenge.userId,
          metadata: { reason: 'mfa_invalid_code' },
        });
      return proof;
    }
    await this.challenges.consume(input.challengeId);

    return ok(
      await startSession(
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
          userId: challenge.userId,
          tokenVersion: challenge.tokenVersion,
          amr: [...challenge.amr, ...SECOND_FACTOR_AMR[proof.value.method]],
          ip: input.ip,
          userAgent: input.userAgent,
        },
      ),
    );
  }
}
