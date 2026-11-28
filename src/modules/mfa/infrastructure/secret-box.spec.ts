import { randomBytes } from 'node:crypto';
import { DEV_MFA_KEY_ID, SecretBox } from './secret-box.js';

const keyEntry = (kid: string) => ({
  kid,
  key: randomBytes(32).toString('base64'),
});

describe('SecretBox', () => {
  const secret = Uint8Array.from(randomBytes(20));

  it('seals and opens a secret for the same user', () => {
    const box = SecretBox.fromConfig([keyEntry('k1')], 'test');

    const sealed = box.seal(secret, 'user-1');

    expect(sealed.keyId).toBe('k1');
    expect(sealed.ciphertext.length).toBe(12 + 16 + secret.length);
    expect(box.open(sealed, 'user-1')).toEqual(secret);
  });

  it('refuses to decrypt under another user id', () => {
    const box = SecretBox.fromConfig([keyEntry('k1')], 'test');
    const sealed = box.seal(secret, 'user-a');

    expect(() => box.open(sealed, 'user-b')).toThrow(/authenticate/);
  });

  it('refuses tampered ciphertext', () => {
    const box = SecretBox.fromConfig([keyEntry('k1')], 'test');
    const sealed = box.seal(secret, 'user-1');
    const tampered = Buffer.from(sealed.ciphertext);
    tampered[tampered.length - 1] = (tampered.at(-1) ?? 0) ^ 1;

    expect(() =>
      box.open({ keyId: sealed.keyId, ciphertext: tampered }, 'user-1'),
    ).toThrow(/authenticate/);
  });

  it('opens with an older key after rotation', () => {
    const k1 = keyEntry('k1');
    const sealed = SecretBox.fromConfig([k1], 'test').seal(secret, 'user-1');
    const rotated = SecretBox.fromConfig([keyEntry('k2'), k1], 'test');

    expect(rotated.open(sealed, 'user-1')).toEqual(secret);
    expect(rotated.seal(secret, 'user-1').keyId).toBe('k2');
    expect(() =>
      SecretBox.fromConfig([keyEntry('k3')], 'test').open(sealed, 'user-1'),
    ).toThrow(/k1/);
  });

  it('uses a fixed dev key when unset outside production and refuses production', () => {
    const first = SecretBox.fromConfig(undefined, 'development');
    const sealed = first.seal(secret, 'user-1');

    expect(sealed.keyId).toBe(DEV_MFA_KEY_ID);
    expect(
      SecretBox.fromConfig(undefined, 'test').open(sealed, 'user-1'),
    ).toEqual(secret);
    expect(() => SecretBox.fromConfig(undefined, 'production')).toThrow(
      /MFA_ENCRYPTION_KEYS/,
    );
  });
});
