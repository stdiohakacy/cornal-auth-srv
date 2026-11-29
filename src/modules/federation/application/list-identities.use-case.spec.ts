import { FederatedIdentity } from '../domain/federated-identity.js';
import {
  FakeUserAccounts,
  InMemoryFederatedIdentities,
  NOW,
} from './federation.test-support.js';
import { ListIdentitiesUseCase } from './list-identities.use-case.js';

describe('ListIdentitiesUseCase', () => {
  it("lists the user's identities and whether a password exists", async () => {
    const identities = new InMemoryFederatedIdentities();
    const accounts = new FakeUserAccounts();
    const user = accounts.add({ email: 'a@b.co', hasPassword: false });
    const identity = FederatedIdentity.link({
      userId: user.userId,
      provider: 'google',
      subject: 'g-1',
      email: 'a@gmail.com',
      emailVerified: true,
      auto: false,
      now: NOW,
    });
    await identities.save(identity);

    expect(
      await new ListIdentitiesUseCase(identities, accounts).execute({
        userId: user.userId,
      }),
    ).toEqual({
      hasPassword: false,
      identities: [
        {
          id: identity.id,
          provider: 'google',
          email: 'a@gmail.com',
          linkedAt: NOW,
          lastUsedAt: null,
        },
      ],
    });
  });
});
