import { generateKeyPair, SignJWT } from 'jose';
import {
  revocationClaimsOf,
  type VerifiedAccessToken,
  verifyAccessToken,
} from './verify-access-token.js';

const ISSUER = 'https://auth.test';
const AUDIENCE = 'cornal-platform';
const ORG = {
  org: 'o1',
  mid: 'm1',
  mv: 3,
  ov: 2,
  pcv: 7,
  pbits: 'AQ',
};

describe('verifyAccessToken', () => {
  let key: CryptoKey;
  let publicKey: CryptoKey;

  beforeAll(async () => {
    const pair = await generateKeyPair('ES256');
    key = pair.privateKey;
    publicKey = pair.publicKey;
  });

  const sign = (
    extra: Record<string, unknown> = {},
    opts: { typ?: string; aud?: string; exp?: number | string } = {},
  ) =>
    new SignJWT({ sid: 's1', uv: 4, amr: ['pwd'], auth_time: 100, ...extra })
      .setProtectedHeader({
        alg: 'ES256',
        kid: 'k1',
        typ: opts.typ ?? 'at+jwt',
      })
      .setSubject('u1')
      .setIssuer(ISSUER)
      .setAudience(opts.aud ?? AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? '10m')
      .sign(key);
  const verify = (token: string) =>
    verifyAccessToken(token, publicKey, { issuer: ISSUER, audience: AUDIENCE });

  it('accepts an org-scoped token and returns every claim', async () => {
    const result = await verify(await sign(ORG));

    expect(result).toMatchObject({
      sub: 'u1',
      sid: 's1',
      uv: 4,
      amr: ['pwd'],
      authTime: 100,
      org: { id: 'o1', mid: 'm1', mv: 3, ov: 2, pcv: 7, pbits: 'AQ' },
    });
    expect(typeof result?.exp).toBe('number');
  });

  it('accepts a token without org claims', async () => {
    const result = await verify(await sign());

    expect(result?.sub).toBe('u1');
    expect(result?.org).toBeUndefined();
  });

  it('rejects partial org claims', async () => {
    const { pcv: _pcv, ...partial } = ORG;

    expect(await verify(await sign(partial))).toBeUndefined();
  });

  it('rejects a wrong typ, a wrong audience, and a token expired more than 30s ago', async () => {
    const nowS = Math.floor(Date.now() / 1000);

    expect(await verify(await sign({}, { typ: 'JWT' }))).toBeUndefined();
    expect(await verify(await sign({}, { aud: 'other' }))).toBeUndefined();
    expect(await verify(await sign({}, { exp: nowS - 60 }))).toBeUndefined();
    expect(await verify(await sign({}, { exp: nowS - 10 }))).toBeDefined();
  });

  it('revocationClaimsOf maps org fields to mid/org/mv/ov', () => {
    const base: VerifiedAccessToken = {
      sub: 'u1',
      sid: 's1',
      uv: 4,
      amr: ['pwd'],
      authTime: 100,
      exp: 200,
    };

    expect(revocationClaimsOf(base)).toEqual({ sub: 'u1', sid: 's1', uv: 4 });
    expect(
      revocationClaimsOf({
        ...base,
        org: { id: 'o1', mid: 'm1', mv: 3, ov: 2, pcv: 7, pbits: 'AQ' },
      }),
    ).toEqual({
      sub: 'u1',
      sid: 's1',
      uv: 4,
      mid: 'm1',
      org: 'o1',
      mv: 3,
      ov: 2,
    });
  });
});
