import { RecordingRevocationIssuer } from '#src/shared/application/revocation.test-support.js';
import {
  InMemoryUserRepository,
  passthroughUow,
} from './identity.test-support.js';
import { RevokeUserTokensUseCase } from './revoke-user-tokens.use-case.js';

describe('RevokeUserTokensUseCase', () => {
  it('bumps tokenVersion and issues a user revocation at the new version', async () => {
    const users = new InMemoryUserRepository();
    const revocations = new RecordingRevocationIssuer();
    const user = users.seed('a@b.co', 'hashed:pw');
    const useCase = new RevokeUserTokensUseCase(
      users,
      passthroughUow,
      revocations,
    );

    await useCase.execute({ userId: user.id, reason: 'mfa_disabled' });

    expect((await users.findById(user.id))?.tokenVersion).toBe(1);
    expect(revocations.issued).toEqual([
      {
        kind: 'user',
        subjectId: user.id,
        minVersion: 1,
        reason: 'mfa_disabled',
      },
    ]);
  });

  it('ignores an unknown user', async () => {
    const revocations = new RecordingRevocationIssuer();
    const useCase = new RevokeUserTokensUseCase(
      new InMemoryUserRepository(),
      passthroughUow,
      revocations,
    );

    await useCase.execute({ userId: 'nobody', reason: 'mfa_disabled' });

    expect(revocations.issued).toEqual([]);
  });
});
