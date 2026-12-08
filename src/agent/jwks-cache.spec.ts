import {
  exportJWK,
  generateKeyPair,
  type JSONWebKeySet,
  type JWK,
  SignJWT,
} from 'jose';
import { verifyAccessToken } from '#src/sdk/verify-access-token.js';
import { JwksCache } from './jwks-cache.js';

const ISSUER = 'https://auth.test';
const AUDIENCE = 'cornal-platform';
const silent = { log: () => {}, warn: () => {}, debug: () => {} };

type Signer = { kid: string; key: CryptoKey; jwk: JWK };
async function signer(kid: string): Promise<Signer> {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  return {
    kid,
    key: privateKey,
    jwk: { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' },
  };
}
const tokenBy = (s: Signer, kid = s.kid) =>
  new SignJWT({ sid: 's1', uv: 0, amr: ['pwd'], auth_time: 1 })
    .setProtectedHeader({ alg: 'ES256', kid, typ: 'at+jwt' })
    .setSubject('u1')
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(s.key);

describe('JwksCache', () => {
  let now: number;
  let published: JSONWebKeySet;
  let failing: boolean;
  let fetches: number;
  let cache: JwksCache;

  const verify = (token: string) =>
    verifyAccessToken(token, cache.getKey, {
      issuer: ISSUER,
      audience: AUDIENCE,
    });

  beforeEach(() => {
    now = 1_000_000;
    failing = false;
    fetches = 0;
    cache = new JwksCache(
      async () => {
        fetches += 1;
        if (failing) throw new Error('auth-api down');
        return published;
      },
      () => now,
      silent,
    );
  });

  afterEach(() => {
    cache.stop();
  });

  it('verifies a token signed by a loaded key', async () => {
    const k1 = await signer('k1');
    published = { keys: [k1.jwk] };
    await cache.start();

    expect((await verify(await tokenBy(k1)))?.sub).toBe('u1');
  });

  it('refetches on an unknown kid and accepts the rotated key', async () => {
    const k1 = await signer('k1');
    const k2 = await signer('k2');
    published = { keys: [k1.jwk] };
    await cache.start();

    published = { keys: [k2.jwk, k1.jwk] };
    now += 60_000;

    expect((await verify(await tokenBy(k2)))?.sub).toBe('u1');
    expect(fetches).toBe(2);
  });

  it('refetches on an unknown kid right after the initial load', async () => {
    const k1 = await signer('k1');
    const k2 = await signer('k2');
    published = { keys: [k1.jwk] };
    await cache.start();

    published = { keys: [k2.jwk, k1.jwk] };

    expect((await verify(await tokenBy(k2)))?.sub).toBe('u1');
  });

  it('refetches on an unknown kid at most once per 30s', async () => {
    const k1 = await signer('k1');
    const forger = await signer('forged');
    published = { keys: [k1.jwk] };
    await cache.start();
    now += 60_000;
    const forged = await tokenBy(forger);

    const results = await Promise.all(
      Array.from({ length: 100 }, () => verify(forged)),
    );
    expect(results.every((r) => r === undefined)).toBe(true);
    expect(fetches).toBe(2);

    now += 29_000;
    await verify(forged);
    expect(fetches).toBe(2);

    now += 1_000;
    await verify(forged);
    expect(fetches).toBe(3);
  });

  it('keeps the last good set when a refresh fails', async () => {
    const k1 = await signer('k1');
    published = { keys: [k1.jwk] };
    await cache.start();

    failing = true;
    await cache.refresh();

    expect(cache.loaded).toBe(true);
    expect((await verify(await tokenBy(k1)))?.sub).toBe('u1');
  });

  it('refreshes on the configured interval', async () => {
    vi.useFakeTimers();
    try {
      const fast = new JwksCache(
        async () => {
          fetches += 1;
          return published;
        },
        () => now,
        silent,
        { everyMs: 2000 },
      );
      await fast.start();
      expect(fetches).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetches).toBe(2);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fetches).toBe(3);
      fast.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not loaded until the first fetch succeeds', async () => {
    const k1 = await signer('k1');
    published = { keys: [k1.jwk] };
    failing = true;
    await cache.start();

    expect(cache.loaded).toBe(false);
    expect(await verify(await tokenBy(k1))).toBeUndefined();

    failing = false;
    await cache.refresh();
    expect(cache.loaded).toBe(true);
  });
});
