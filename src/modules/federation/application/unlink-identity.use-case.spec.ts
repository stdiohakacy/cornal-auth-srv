import { FederatedIdentity } from '../domain/federated-identity.js';
import {
  IdentityNotFoundError,
  LastLoginMethodError,
} from '../domain/federation.errors.js';
import {
  clockAt,
  FakeUserAccounts,
  InMemoryFederatedIdentities,
  NOW,
  passthroughUow,
} from './federation.test-support.js';
import { UnlinkIdentityUseCase } from './unlink-identity.use-case.js';

async function setup(hasPassword: boolean) {
  const identities = new InMemoryFederatedIdentities();
  const accounts = new FakeUserAccounts();
  const user = accounts.add({ email: 'a@b.co', hasPassword });
  const identity = FederatedIdentity.link({
    userId: user.userId,
    provider: 'google',
    subject: 'g-1',
    email: 'a@b.co',
    emailVerified: true,
    auto: false,
    now: NOW,
  });
  await identities.save(identity);
  identities.events.length = 0;
  const useCase = new UnlinkIdentityUseCase(
    identities,
    accounts,
    passthroughUow,
    clockAt(NOW),
  );
  return { identities, accounts, user, identity, useCase };
}

describe('UnlinkIdentityUseCase', () => {
  it('the last sign-in method → LastLoginMethod, nothing removed', async () => {
    const { identities, user, identity, useCase } = await setup(false);

    const result = await useCase.execute({
      userId: user.userId,
      identityId: identity.id,
    });

    expect(!result.ok && result.error).toBeInstanceOf(LastLoginMethodError);
    expect(identities.rows.size).toBe(1);
  });

  it('with a password → removed + unlinked event', async () => {
    const { identities, user, identity, useCase } = await setup(true);

    const result = await useCase.execute({
      userId: user.userId,
      identityId: identity.id,
    });

    expect(result).toEqual({ ok: true, value: undefined });
    expect(identities.rows.size).toBe(0);
    expect(identities.events).toEqual(['federation.identity.unlinked']);
  });

  it("someone else's identity → IdentityNotFound", async () => {
    const { accounts, identity, useCase } = await setup(true);
    const other = accounts.add({ email: 'x@b.co' });

    const result = await useCase.execute({
      userId: other.userId,
      identityId: identity.id,
    });

    expect(!result.ok && result.error).toBeInstanceOf(IdentityNotFoundError);
  });

  it('a malformed identity id → IdentityNotFound', async () => {
    const { user, useCase } = await setup(true);

    const result = await useCase.execute({
      userId: user.userId,
      identityId: 'not-a-uuid',
    });

    expect(!result.ok && result.error).toBeInstanceOf(IdentityNotFoundError);
  });
});
