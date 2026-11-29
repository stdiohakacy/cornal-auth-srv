import { MfaFactor } from '../domain/mfa-factor.js';
import { HasMfaUseCase } from './has-mfa.use-case.js';
import { InMemoryMfaFactors } from './mfa.test-support.js';

describe('HasMfaUseCase', () => {
  it('is true only for a confirmed factor', async () => {
    const factors = new InMemoryMfaFactors();
    const useCase = new HasMfaUseCase(factors);
    const now = new Date();
    const factor = MfaFactor.enroll({
      userId: 'u1',
      keyId: 'k',
      ciphertext: new Uint8Array(1),
      now,
    });
    await factors.save(factor);

    expect(await useCase.execute({ userId: 'u1' })).toBe(false);
    factor.confirm(now);
    expect(await useCase.execute({ userId: 'u1' })).toBe(true);
    expect(await useCase.execute({ userId: 'u2' })).toBe(false);
  });
});
