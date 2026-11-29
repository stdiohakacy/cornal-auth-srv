import type { Clock, UnitOfWork } from '#src/shared/application/ports.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import type { FederatedIdentityId } from '../domain/federated-identity.js';
import {
  IdentityNotFoundError,
  LastLoginMethodError,
} from '../domain/federation.errors.js';
import type { FederatedIdentityRepository, UserAccounts } from './ports.js';

/** Rule 4: an identity can go only while another sign-in method (password or identity) remains. */
export class UnlinkIdentityUseCase {
  constructor(
    private readonly identities: FederatedIdentityRepository,
    private readonly accounts: UserAccounts,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  execute(input: {
    userId: string;
    identityId: string;
  }): Promise<Result<void, IdentityNotFoundError | LastLoginMethodError>> {
    return this.uow.run<void, IdentityNotFoundError | LastLoginMethodError>(
      async () => {
        // route param validated as uuid; an id of ours or nothing
        const identity = await this.identities.findById(
          input.identityId as FederatedIdentityId,
        );
        if (!identity || identity.userId !== input.userId)
          return err(new IdentityNotFoundError());
        const [account, all] = await Promise.all([
          this.accounts.find({ userId: input.userId }),
          this.identities.listByUser(input.userId),
        ]);
        const others = all.filter((other) => other.id !== identity.id).length;
        if (!account?.hasPassword && others === 0)
          return err(new LastLoginMethodError());
        identity.unlink(this.clock.now());
        await this.identities.remove(identity);
        return ok(undefined);
      },
    );
  }
}
