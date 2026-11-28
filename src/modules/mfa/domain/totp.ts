import { createHmac, timingSafeEqual } from 'node:crypto';
import { inSeconds } from '#src/shared/domain/duration.js';
import { MFA_POLICY } from './mfa-policy.js';

/** RFC 4648 base32 alphabet: what authenticator apps expect in `otpauth://` secrets. */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Case-insensitive; spaces and `=` padding are ignored. Throws on any other character. */
export function base32Decode(text: string): Uint8Array {
  const clean = text.replace(/[\s=]/g, '').toUpperCase();
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) throw new Error(`Invalid base32 character: ${char}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

export const totpStep = (
  nowMs: number,
  periodMs: number = MFA_POLICY.periodMs,
): number => Math.floor(nowMs / periodMs);

/** HOTP (RFC 4226) over the TOTP step, zero-padded to `digits`. */
export function totpCode(
  secret: Uint8Array,
  step: number,
  digits: number = MFA_POLICY.digits,
): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const offset = (mac.at(-1) ?? 0) & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

const CODE_PATTERN = new RegExp(`^\\d{${MFA_POLICY.digits}}$`);

/** Matched step (for anti-replay), or undefined. Accepts ±window steps of clock skew. */
export function verifyTotp(
  secret: Uint8Array,
  code: string,
  nowMs: number,
): number | undefined {
  if (!CODE_PATTERN.test(code)) return undefined;
  const presented = Buffer.from(code);
  const now = totpStep(nowMs);
  let matched: number | undefined;
  // check every candidate, so timing does not reveal which step matched
  for (let delta = -MFA_POLICY.window; delta <= MFA_POLICY.window; delta += 1) {
    const step = now + delta;
    if (timingSafeEqual(presented, Buffer.from(totpCode(secret, step))))
      matched ??= step;
  }
  return matched;
}

export function otpauthUri(input: {
  readonly issuer: string;
  readonly account: string;
  readonly secret: Uint8Array;
}): string {
  const issuer = encodeURIComponent(input.issuer);
  const label = `${issuer}:${encodeURIComponent(input.account)}`;
  const params = [
    `secret=${base32Encode(input.secret)}`,
    `issuer=${issuer}`,
    'algorithm=SHA1',
    `digits=${MFA_POLICY.digits}`,
    `period=${inSeconds(MFA_POLICY.periodMs)}`,
  ];
  return `otpauth://totp/${label}?${params.join('&')}`;
}
