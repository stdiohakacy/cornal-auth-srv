import { User } from '../domain/user.js';
import { FindUserAccountUseCase } from './find-user-account.use-case.js';
import {
  emailOf,
  fixedClock,
  InMemoryUserRepository,
  NOW,
} from './identity.test-support.js';

function setup() {
  const users = new InMemoryUserRepository();
  return { users, find: new FindUserAccountUseCase(users, fixedClock) };
}

describe('FindUserAccountUseCase', () => {
  it('finds by email case-insensitively', async () => {
    const { users, find } = setup();
    const user = users.seed('alice@example.com');

    expect(await find.execute({ email: 'Alice@Example.COM' })).toEqual({
      userId: user.id,
      email: 'alice@example.com',
      emailVerified: false,
      hasPassword: true,
      canAuthenticate: true,
      tokenVersion: 0,
    });
  });

  it('reports hasPassword false for a federated user', async () => {
    const { users, find } = setup();
    const user = User.registerFederated({ email: emailOf('g@b.co'), now: NOW });
    await users.save(user);

    expect(await find.execute({ userId: user.id })).toMatchObject({
      emailVerified: true,
      hasPassword: false,
    });
  });

  it('unknown or invalid → undefined', async () => {
    const { find } = setup();

    expect(await find.execute({ email: 'nobody@b.co' })).toBeUndefined();
    expect(await find.execute({ email: 'not-an-email' })).toBeUndefined();
    expect(
      await find.execute({ userId: '01900000-0000-7000-8000-000000000000' }),
    ).toBeUndefined();
  });

  it('locked user → canAuthenticate false', async () => {
    const { users, find } = setup();
    const user = users.seed('l@b.co');
    user.lock(NOW, 60_000);

    expect((await find.execute({ userId: user.id }))?.canAuthenticate).toBe(
      false,
    );
  });

  it('returns undefined for a malformed user id', async () => {
    const { find } = setup();
    expect(await find.execute({ userId: 'nobody' })).toBeUndefined();
  });
});
