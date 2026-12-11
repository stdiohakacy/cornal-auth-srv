import type { ClientType } from './ports.js';
import type { LoginOutcome, SecondFactorGate } from './second-factor-gate.js';

/**
 * Façade for modules that authenticate the first factor themselves (federation): same MFA branch
 * and session start as a password login, with the caller's `amr`.
 */
export class StartAuthenticatedSessionUseCase {
  constructor(private readonly gate: SecondFactorGate) {}

  execute(input: {
    userId: string;
    tokenVersion: number;
    amr: readonly string[];
    ip: string | null;
    userAgent: string | null;
    clientType: ClientType;
  }): Promise<LoginOutcome> {
    return this.gate.begin(input);
  }
}
