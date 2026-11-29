import { createHash, randomBytes } from 'node:crypto';
import type {
  MfaFactor,
  MfaFactorId,
  SealedTotpSecret,
} from '../domain/mfa-factor.js';
import type {
  MfaAccountLabel,
  MfaFactorRepository,
  MfaSecrets,
  RecoveryCodeRepository,
  RecoveryCodes,
} from './ports.js';

const key = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/** In-memory MfaFactorRepository with the same anti-replay rule as the SQL one. */
export class InMemoryMfaFactors implements MfaFactorRepository {
  readonly factors = new Map<string, MfaFactor>();
  readonly lastStep = new Map<string, number>();

  async confirmedOf(userId: string) {
    return [...this.factors.values()].find(
      (f) => f.userId === userId && f.confirmed,
    );
  }
  async pendingOf(userId: string) {
    return [...this.factors.values()].find(
      (f) => f.userId === userId && !f.confirmed,
    );
  }
  async deletePendingOf(userId: string) {
    for (const [id, f] of this.factors)
      if (f.userId === userId && !f.confirmed) this.factors.delete(id);
  }
  async save(factor: MfaFactor) {
    this.factors.set(factor.id, factor);
    factor.markPersisted();
  }
  async remove(factor: MfaFactor) {
    this.factors.delete(factor.id);
  }
  async consumeStep(factorId: MfaFactorId, step: number) {
    if ((this.lastStep.get(factorId) ?? 0) >= step) return false;
    this.lastStep.set(factorId, step);
    return true;
  }
}

export class InMemoryRecoveryCodes implements RecoveryCodeRepository {
  readonly byUser = new Map<string, Map<string, boolean>>(); // hash hex → used

  async replaceAll(userId: string, hashes: readonly Uint8Array[]) {
    this.byUser.set(userId, new Map(hashes.map((h) => [key(h), false])));
  }
  async consume(userId: string, hash: Uint8Array) {
    const codes = this.byUser.get(userId);
    if (codes?.get(key(hash)) !== false) return false;
    codes.set(key(hash), true);
    return true;
  }
  async remaining(userId: string) {
    return [...(this.byUser.get(userId)?.values() ?? [])].filter((u) => !u)
      .length;
  }
}

/** Not encryption: binds the plaintext to the user id so a wrong user fails, like AES-GCM's AAD. */
export const testSecrets = (): MfaSecrets => ({
  seal: (plaintext, userId): SealedTotpSecret => ({
    keyId: 'fake',
    ciphertext: Uint8Array.from([...Buffer.from(`${userId}:`), ...plaintext]),
  }),
  open: (sealed, userId) => {
    const prefix = Buffer.from(`${userId}:`);
    const raw = Buffer.from(sealed.ciphertext);
    if (!raw.subarray(0, prefix.length).equals(prefix))
      throw new Error('wrong user');
    return Uint8Array.from(raw.subarray(prefix.length));
  },
});

/** Same normalization as RecoveryCodeHasher, with an unkeyed hash. */
export const testRecoveryCodes = (): RecoveryCodes => ({
  generate: (count) =>
    Array.from({ length: count }, () => randomBytes(5).toString('hex')),
  hash: (input) =>
    createHash('sha256')
      .update(input.replace(/[\s-]/g, '').toLowerCase())
      .digest(),
});
export const labelOf = (email: string): MfaAccountLabel => ({
  emailOf: async () => email,
});

/** Records USER_TOKEN_REVOKER calls (identity's RevokeUserTokensUseCase in production). */
export class RecordingTokenRevoker {
  readonly revoked: { userId: string; reason: string }[] = [];
  async revoke(userId: string, reason: string) {
    this.revoked.push({ userId, reason });
  }
}
