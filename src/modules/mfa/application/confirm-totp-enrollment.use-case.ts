import type { Clock, UnitOfWork } from '#src/shared/application/ports.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import {
  MfaInvalidCodeError,
  MfaNotEnrolledError,
} from '../domain/mfa.errors.js';
import { MFA_POLICY } from '../domain/mfa-policy.js';
import { verifyTotp } from '../domain/totp.js';
import type {
  MfaFactorRepository,
  MfaSecrets,
  RecoveryCodeRepository,
  RecoveryCodes,
} from './ports.js';

/**
 * First code proves the authenticator holds the secret. The step is consumed (it cannot be replayed
 * later) and 10 recovery codes replace any older set. Raw codes are returned once, never stored.
 */
export class ConfirmTotpEnrollmentUseCase {
  constructor(
    private readonly factors: MfaFactorRepository,
    private readonly recovery: RecoveryCodeRepository,
    private readonly secrets: MfaSecrets,
    private readonly codes: RecoveryCodes,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  async execute(input: {
    userId: string;
    code: string;
  }): Promise<
    Result<
      { recoveryCodes: string[] },
      MfaNotEnrolledError | MfaInvalidCodeError
    >
  > {
    const factor = await this.factors.pendingOf(input.userId);
    if (factor === undefined) return err(new MfaNotEnrolledError());

    const now = this.clock.now();
    const secret = this.secrets.open(factor.sealed, input.userId);
    const step = verifyTotp(secret, input.code, now.getTime());
    if (step === undefined) return err(new MfaInvalidCodeError());

    const recoveryCodes = this.codes.generate(MFA_POLICY.recoveryCodeCount);
    return this.uow.run(async () => {
      // saved first (insert-or-confirm), so the step lands on a stored row
      factor.confirm(now);
      await this.factors.save(factor);
      if (!(await this.factors.consumeStep(factor.id, step)))
        return err(new MfaInvalidCodeError());
      await this.recovery.replaceAll(
        input.userId,
        recoveryCodes.map((code) => this.codes.hash(code)),
      );
      return ok({ recoveryCodes });
    });
  }
}
