import type { MfaFactorRepository } from './ports.js';

/** Façade for login: does this user have to pass a second factor? */
export class HasMfaUseCase {
  constructor(private readonly factors: MfaFactorRepository) {}

  async execute(input: { userId: string }): Promise<boolean> {
    return (await this.factors.confirmedOf(input.userId)) !== undefined;
  }
}
