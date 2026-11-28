import { randomBytes } from 'node:crypto';
import type { Clock, UnitOfWork } from '#src/shared/application/ports.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import { MfaFactor } from '../domain/mfa-factor.js';
import { MfaAlreadyEnrolledError } from '../domain/mfa.errors.js';
import { MFA_POLICY } from '../domain/mfa-policy.js';
import { base32Encode, otpauthUri } from '../domain/totp.js';
import type {
  MfaAccountLabel,
  MfaFactorRepository,
  MfaSecrets,
} from './ports.js';

export type TotpEnrollment = {
  readonly factorId: string;
  readonly otpauthUri: string;
  /** base32, for manual entry when the QR code cannot be scanned. */
  readonly secret: string;
};

/** New pending TOTP factor; a previous unconfirmed one (an abandoned QR code) is dropped. */
export class StartTotpEnrollmentUseCase {
  constructor(
    private readonly factors: MfaFactorRepository,
    private readonly secrets: MfaSecrets,
    private readonly label: MfaAccountLabel,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly issuer: string,
  ) {}

  async execute(input: {
    userId: string;
  }): Promise<Result<TotpEnrollment, MfaAlreadyEnrolledError>> {
    if (await this.factors.confirmedOf(input.userId))
      return err(new MfaAlreadyEnrolledError());

    const secret = Uint8Array.from(randomBytes(MFA_POLICY.secretBytes));
    const sealed = this.secrets.seal(secret, input.userId);
    const factor = MfaFactor.enroll({
      userId: input.userId,
      keyId: sealed.keyId,
      ciphertext: sealed.ciphertext,
      now: this.clock.now(),
    });
    await this.uow.run(async () => {
      await this.factors.deletePendingOf(input.userId);
      await this.factors.save(factor);
      return ok(undefined);
    });

    const account = (await this.label.emailOf(input.userId)) ?? input.userId;
    return ok({
      factorId: factor.id,
      otpauthUri: otpauthUri({ issuer: this.issuer, account, secret }),
      secret: base32Encode(secret),
    });
  }
}
