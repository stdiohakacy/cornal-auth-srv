import { createHmac, randomBytes } from 'node:crypto';
import type { AppConfig } from '#src/config/env.schema.js';
import { base32Encode } from '../domain/totp.js';
import { devKeyFor } from './dev-keys.js';

/** 10 base32 chars = 50 bits: shown once, typed by hand, so short but unguessable within rate limits. */
const CODE_CHARS = 10;

const normalize = (input: string): string =>
  input.replace(/[\s-]/g, '').toLowerCase();

/** Recovery codes are stored as HMAC-SHA256(server key, code): a DB leak alone cannot replay them. */
export class RecoveryCodeHasher {
  readonly #key: Buffer;

  constructor(key: string | Buffer) {
    this.#key = typeof key === 'string' ? Buffer.from(key, 'utf8') : key;
  }

  static fromConfig(
    key: AppConfig['MFA_RECOVERY_CODE_KEY'],
    nodeEnv: AppConfig['NODE_ENV'],
  ): RecoveryCodeHasher {
    return new RecoveryCodeHasher(
      key ?? devKeyFor('mfa-recovery', nodeEnv, 'MFA_RECOVERY_CODE_KEY'),
    );
  }

  /** `xxxxx-xxxxx`, lowercase base32. */
  generate(count: number): string[] {
    const codes = new Set<string>();
    while (codes.size < count) {
      const raw = base32Encode(randomBytes(8))
        .slice(0, CODE_CHARS)
        .toLowerCase();
      codes.add(`${raw.slice(0, 5)}-${raw.slice(5)}`);
    }
    return [...codes];
  }

  hash(input: string): Buffer {
    return createHmac('sha256', this.#key).update(normalize(input)).digest();
  }
}
