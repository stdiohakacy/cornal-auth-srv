import type { MfaFactorRepository, RecoveryCodeRepository } from './ports.js';

export type MfaStatus = {
  readonly totp: 'none' | 'pending' | 'enabled';
  readonly recoveryCodesRemaining: number;
};

export class GetMfaStatusUseCase {
  constructor(
    private readonly factors: MfaFactorRepository,
    private readonly recovery: RecoveryCodeRepository,
  ) {}

  async execute(input: { userId: string }): Promise<MfaStatus> {
    if (await this.factors.confirmedOf(input.userId))
      return {
        totp: 'enabled',
        recoveryCodesRemaining: await this.recovery.remaining(input.userId),
      };
    const pending = await this.factors.pendingOf(input.userId);
    return { totp: pending ? 'pending' : 'none', recoveryCodesRemaining: 0 };
  }
}
