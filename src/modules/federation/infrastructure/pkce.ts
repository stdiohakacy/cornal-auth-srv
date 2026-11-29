import { createHash, randomBytes } from 'node:crypto';
import type { OidcSecrets } from '../application/ports.js';

/** RFC 7636: verifier = 32 random bytes base64url (43 chars), challenge = BASE64URL(SHA256(verifier)). */
export const nodeOidcSecrets: OidcSecrets = {
  random: () => randomBytes(32).toString('base64url'),
  challengeOf: (verifier) =>
    createHash('sha256').update(verifier).digest('base64url'),
  hash: (value) => createHash('sha256').update(value).digest('hex'),
};
