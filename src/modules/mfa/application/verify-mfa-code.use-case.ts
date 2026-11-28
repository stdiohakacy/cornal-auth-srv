import type { Clock, UnitOfWork } from '#src/shared/application/ports.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import {
  MfaInvalidCodeError,
  MfaNotEnrolledError,
} from '../domain/mfa.errors.js';
import { verifyTotp } from '../domain/totp.js';
import type {
  MfaFactorRepository,
  MfaSecrets,
  RecoveryCodeRepository,
  RecoveryCodes,
} from './ports.js';

export type MfaMethod = 'totp' | 'recovery';

/**
 * Façade for other modules (login challenge, MFA disable): proves the second factor once.
 * TOTP steps and recovery codes are consumed atomically, so a code never works twice.
 */
export class VerifyMfaCodeUseCase {
  constructor(
    private readonly factors: MfaFactorRepository,
    private readonly recovery: RecoveryCodeRepository,
    private readonly secrets: MfaSecrets,
    private readonly codes: RecoveryCodes,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  async execute(
    input:
      | { userId: string; code: string; recoveryCode?: undefined }
      | { userId: string; recoveryCode: string; code?: undefined },
  ): Promise<
    Result<{ method: MfaMethod }, MfaNotEnrolledError | MfaInvalidCodeError>
  > {
    const factor = await this.factors.confirmedOf(input.userId);
    if (factor === undefined) return err(new MfaNotEnrolledError());

    if (input.recoveryCode !== undefined) {
      const hash = this.codes.hash(input.recoveryCode);
      return this.uow.run(async () =>
        (await this.recovery.consume(input.userId, hash))
          ? ok({ method: 'recovery' as const })
          : err(new MfaInvalidCodeError()),
      );
    }

    const secret = this.secrets.open(factor.sealed, input.userId);
    const step = verifyTotp(secret, input.code, this.clock.now().getTime());
    if (step === undefined) return err(new MfaInvalidCodeError());
    return this.uow.run(async () =>
      (await this.factors.consumeStep(factor.id, step))
        ? ok({ method: 'totp' as const })
        : err(new MfaInvalidCodeError()),
    );
  }
}
