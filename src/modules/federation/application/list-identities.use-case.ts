import type { Provider } from '../domain/federated-identity.js';
import type { FederatedIdentityRepository, UserAccounts } from './ports.js';

export type IdentityListing = {
  readonly hasPassword: boolean;
  readonly identities: readonly {
    readonly id: string;
    readonly provider: Provider;
    readonly email: string | null;
    readonly linkedAt: Date;
    readonly lastUsedAt: Date | null;
  }[];
};

/** Sign-in methods of the current user (settings page). */
export class ListIdentitiesUseCase {
  constructor(
    private readonly identities: FederatedIdentityRepository,
    private readonly accounts: UserAccounts,
  ) {}

  async execute(input: { userId: string }): Promise<IdentityListing> {
    const [account, identities] = await Promise.all([
      this.accounts.find({ userId: input.userId }),
      this.identities.listByUser(input.userId),
    ]);
    return {
      hasPassword: account?.hasPassword ?? false,
      identities: identities.map((identity) => ({
        id: identity.id,
        provider: identity.provider,
        email: identity.snapshot.email,
        linkedAt: identity.snapshot.linkedAt,
        lastUsedAt: identity.snapshot.lastUsedAt,
      })),
    };
  }
}
