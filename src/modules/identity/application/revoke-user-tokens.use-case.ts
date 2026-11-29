import type {
  RevocationIssuer,
  UnitOfWork,
} from '#src/shared/application/ports.js';
import { ok } from '#src/shared/domain/result.js';
import type { UserId } from '../domain/user.js';
import type { UserRepository } from './ports.js';

/**
 * Façade: invalidate every access token of a user now (tokenVersion++ plus a `user` revocation).
 * Runs inside the caller's unit of work when there is one (a nested run joins it).
 */
export class RevokeUserTokensUseCase {
  constructor(
    private readonly users: UserRepository,
    private readonly uow: UnitOfWork,
    private readonly revocations: RevocationIssuer,
  ) {}

  async execute(input: { userId: string; reason: string }): Promise<void> {
    // ids come from other modules' rows referencing users(id): trusted boundary
    const user = await this.users.findById(input.userId as UserId);
    if (user === undefined) return;
    await this.uow.run(async () => {
      user.revokeTokens();
      await this.revocations.issue({
        kind: 'user',
        subjectId: user.id,
        minVersion: user.tokenVersion,
        reason: input.reason,
      });
      await this.users.save(user);
      return ok(undefined);
    });
  }
}
