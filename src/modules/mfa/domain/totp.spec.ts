import {
  base32Decode,
  base32Encode,
  otpauthUri,
  totpCode,
  totpStep,
  verifyTotp,
} from './totp.js';

const RFC_SECRET = new TextEncoder().encode('12345678901234567890');
const stepAt = (unixSeconds: number) => totpStep(unixSeconds * 1000);

describe('TOTP (RFC 6238)', () => {
  it('matches the RFC 6238 SHA1 test vectors', () => {
    const vectors: [number, string][] = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
      [20000000000, '65353130'],
    ];
    const got = vectors.map(([t]) => [t, totpCode(RFC_SECRET, stepAt(t), 8)]);

    expect(got).toEqual(vectors);
  });

  it('produces 6-digit codes by default', () => {
    expect(totpCode(RFC_SECRET, stepAt(59))).toBe('287082');
  });

  it('verify returns the matched step within ±1', () => {
    const nowMs = 1_700_000_000_000;
    const s = totpStep(nowMs);

    for (const step of [s - 1, s, s + 1]) {
      expect(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, step), nowMs)).toBe(
        step,
      );
    }
    for (const step of [s - 2, s + 2]) {
      expect(
        verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, step), nowMs),
      ).toBeUndefined();
    }
  });

  it('rejects non-digit, short and long codes', () => {
    const nowMs = 59_000;
    for (const code of ['12345', '1234567', 'abcdef', '28708 ', '']) {
      expect(verifyTotp(RFC_SECRET, code, nowMs)).toBeUndefined();
    }
  });

  it('base32 round-trips and decodes RFC 4648 vectors', () => {
    const foobar = new TextEncoder().encode('foobar');

    expect(base32Encode(foobar)).toBe('MZXW6YTBOI');
    expect(base32Decode('MZXW6YTBOI')).toEqual(foobar);
    expect(base32Decode('mzxw 6ytb oi==')).toEqual(foobar);
    expect(base32Encode(new TextEncoder().encode('f'))).toBe('MY');
    expect(() => base32Decode('MZ1W')).toThrow(/base32/);
  });

  it('builds an otpauth URI with encoded label and issuer', () => {
    const uri = otpauthUri({
      issuer: 'Cornal',
      account: 'a+b@x.io',
      secret: RFC_SECRET,
    });

    expect(uri).toBe(
      `otpauth://totp/Cornal:a%2Bb%40x.io?secret=${base32Encode(RFC_SECRET)}&issuer=Cornal&algorithm=SHA1&digits=6&period=30`,
    );
  });
});
