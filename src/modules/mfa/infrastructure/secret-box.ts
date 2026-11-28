import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { AppConfig } from '#src/config/env.schema.js';
import { devKeyFor } from './dev-keys.js';

export const DEV_MFA_KEY_ID = 'dev-insecure';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type MfaKey = { readonly kid: string; readonly key: Buffer };
export type SealedSecret = {
  readonly keyId: string;
  readonly ciphertext: Buffer;
};

/**
 * AES-256-GCM for TOTP secrets. AAD = user id, so a ciphertext copied onto another user's row
 * does not decrypt. Layout `iv(12) | tag(16) | ciphertext`; `keyId` picks the key (rotation).
 */
export class SecretBox {
  readonly #active: MfaKey;
  readonly #byKid: ReadonlyMap<string, Buffer>;

  private constructor(keys: readonly [MfaKey, ...MfaKey[]]) {
    this.#active = keys[0];
    this.#byKid = new Map(keys.map(({ kid, key }) => [kid, key]));
  }

  static fromConfig(
    keys: AppConfig['MFA_ENCRYPTION_KEYS'],
    nodeEnv: AppConfig['NODE_ENV'],
  ): SecretBox {
    if (keys === undefined)
      return new SecretBox([
        {
          kid: DEV_MFA_KEY_ID,
          key: devKeyFor('mfa-secret', nodeEnv, 'MFA_ENCRYPTION_KEYS'),
        },
      ]);
    const [first, ...rest] = keys.map(({ kid, key }) => ({
      kid,
      key: Buffer.from(key, 'base64'),
    }));
    if (first === undefined) throw new Error('MFA_ENCRYPTION_KEYS is empty');
    return new SecretBox([first, ...rest]);
  }

  seal(plaintext: Uint8Array, userId: string): SealedSecret {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.#active.key, iv);
    cipher.setAAD(Buffer.from(userId, 'utf8'));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      keyId: this.#active.kid,
      ciphertext: Buffer.concat([iv, cipher.getAuthTag(), body]),
    };
  }

  /** Throws on an unknown key id, a wrong user id or any tampering. */
  open(sealed: SealedSecret, userId: string): Uint8Array {
    const key = this.#byKid.get(sealed.keyId);
    if (key === undefined)
      throw new Error(`No MFA encryption key with kid ${sealed.keyId}`);
    const raw = Buffer.from(sealed.ciphertext);
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const body = raw.subarray(IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(userId, 'utf8'));
    decipher.setAuthTag(tag);
    return Uint8Array.from(
      Buffer.concat([decipher.update(body), decipher.final()]),
    );
  }
}
