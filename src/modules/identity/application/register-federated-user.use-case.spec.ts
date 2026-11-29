import { EmailTakenError } from '../domain/identity.errors.js';
import {
  fixedClock,
  InMemoryUserRepository,
  NOW,
  passthroughUow,
} from './identity.test-support.js';
import { RegisterFederatedUserUseCase } from './register-federated-user.use-case.js';

function setup() {
  const users = new InMemoryUserRepository();
  return {
    users,
    register: new RegisterFederatedUserUseCase(
      users,
      passthroughUow,
      fixedClock,
    ),
  };
}

describe('RegisterFederatedUserUseCase', () => {
  it('creates a verified user without a password', async () => {
    const { users, register } = setup();

    const result = await register.execute({ email: 'G@B.co' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.tokenVersion).toBe(0);
    const user = users.rows.get(result.value.userId);
    expect(user?.email.value).toBe('g@b.co');
    expect(user?.emailVerifiedAt).toEqual(NOW);
    expect(user?.passwordHash).toBeNull();
  });

  it('taken email → EmailTakenError', async () => {
    const { users, register } = setup();
    users.seed('g@b.co');

    const result = await register.execute({ email: 'g@b.co' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(EmailTakenError);
  });

  it('losing the insert race → EmailTakenError', async () => {
    const { users, register } = setup();
    users.failNextSaveWithEmailTaken = true;

    const result = await register.execute({ email: 'g@b.co' });

    expect(!result.ok && result.error).toBeInstanceOf(EmailTakenError);
  });
});
