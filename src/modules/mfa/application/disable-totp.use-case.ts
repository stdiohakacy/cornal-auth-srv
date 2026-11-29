import type { Clock, UnitOfWork } from '#src/shared/application/ports.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import {
  type MfaInvalidCodeError,
  MfaNotEnrolledError,
} from '../domain/mfa.errors.js';
import type {
  MfaFactorRepository,
  RecoveryCodeRepository,
  UserTokenRevoker,
} from './ports.js';
import type { VerifyMfaCodeUseCase } from './verify-mfa-code.use-case.js';

/**
 * Removing the second factor needs it one last time (step-up). One transaction: the code is
 * consumed, the factor and recovery codes go, every access token goes stale (tokenVersion++).
 */
export class DisableTotpUseCase {
  constructor(
    private readonly factors: MfaFactorRepository,
    private readonly recovery: RecoveryCodeRepository,
    private readonly verify: VerifyMfaCodeUseCase,
    private readonly tokens: UserTokenRevoker,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  execute(
    input:
      | { userId: string; code: string; recoveryCode?: undefined }
      | { userId: string; recoveryCode: string; code?: undefined },
  ): Promise<Result<void, MfaNotEnrolledError | MfaInvalidCodeError>> {
    return this.uow.run(async () => {
      const proof = await this.verify.execute(input);
      if (!proof.ok) return proof;
      const factor = await this.factors.confirmedOf(input.userId);
      if (factor === undefined) return err(new MfaNotEnrolledError());

      factor.disable(this.clock.now());
      await this.factors.remove(factor);
      await this.recovery.replaceAll(input.userId, []);
      await this.tokens.revoke(input.userId, 'mfa_disabled');
      return ok(undefined);
    });
  }
}
