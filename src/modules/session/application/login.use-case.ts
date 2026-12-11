import type { DomainError } from '#src/shared/domain/domain-error.js';
import { ok, type Result } from '#src/shared/domain/result.js';
import type { ClientType, CredentialsVerifier } from './ports.js';
import type { LoginOutcome, SecondFactorGate } from './second-factor-gate.js';

const AMR = ['pwd'] as const;

export type { LoginOutcome } from './second-factor-gate.js';

/**
 * Password login. Credential checks (rate limit, lockout, Argon2 gate, dummy hash) live in
 * identity's façade; the MFA branch and session start are `SecondFactorGate`.
 */
export class LoginUseCase<E extends DomainError> {
  constructor(
    private readonly credentials: CredentialsVerifier<E>,
    private readonly gate: SecondFactorGate,
  ) {}

  async execute(input: {
    email: string;
    password: string;
    ip: string | null;
    userAgent: string | null;
    clientType: ClientType;
  }): Promise<Result<LoginOutcome, E>> {
    const verified = await this.credentials.verify({
      email: input.email,
      password: input.password,
    });
    if (!verified.ok) return verified;
    const { userId, tokenVersion } = verified.value;

    return ok(
      await this.gate.begin({
        userId,
        tokenVersion,
        amr: AMR,
        ip: input.ip,
        userAgent: input.userAgent,
        clientType: input.clientType,
      }),
    );
  }
}
