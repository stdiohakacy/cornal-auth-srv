import { generateKeyPair, SignJWT } from 'jose';
import { RevocationMap } from '#src/sdk/revocation-map.js';
import { type AuthzDeps, authorize } from './authorize.js';

const ISSUER = 'https://auth.test';
const AUDIENCE = 'cornal-platform';
const STALE = 'Bearer error="invalid_token", error_description="token_stale"';
const ORG = { org: 'o1', mid: 'm1', mv: 3, ov: 2, pcv: 7, pbits: 'AQ' };

describe('authorize', () => {
  let key: CryptoKey;
  let deps: AuthzDeps;
  let map: RevocationMap;
  let staleForMs: number;
  let failOpen: string[];

  beforeAll(async () => {
    const pair = await generateKeyPair('ES256');
    key = pair.privateKey;
    deps = {
      keys: pair.publicKey,
      issuer: ISSUER,
      audience: AUDIENCE,
      map: new RevocationMap(),
      feedStaleForMs: () => staleForMs,
      staleAfterMs: 30_000,
      failClosedPrefixes: ['/admin', '/finance'],
      nowMs: () => Date.now(),
      onFailOpen: (path) => void failOpen.push(path),
    };
  });

  beforeEach(() => {
    map = new RevocationMap();
    deps = { ...deps, map };
    staleForMs = 0;
    failOpen = [];
  });

  const token = (extra: Record<string, unknown> = {}) =>
    new SignJWT({ sid: 's1', uv: 1, amr: ['pwd'], auth_time: 1, ...extra })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1', typ: 'at+jwt' })
      .setSubject('u1')
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(key);
  const run = (authorization: string | undefined, path = '/orders') =>
    authorize({ authorization, path }, deps);

  it('returns 200 with user/session headers and no org headers for a personal token', async () => {
    const decision = await run(`Bearer ${await token()}`);

    expect(decision).toEqual({
      status: 200,
      headers: { 'x-cornal-user': 'u1', 'x-cornal-session': 's1' },
    });
  });

  it('returns org, pcv and pbits headers for an org-scoped token', async () => {
    const decision = await run(`Bearer ${await token(ORG)}`);

    expect(decision).toEqual({
      status: 200,
      headers: {
        'x-cornal-user': 'u1',
        'x-cornal-session': 's1',
        'x-cornal-org': 'o1',
        'x-cornal-pcv': '7',
        'x-cornal-pbits': 'AQ',
      },
    });
  });

  it('returns 401 token_stale for a revoked session', async () => {
    map.apply({
      kind: 'session',
      subjectId: 's1',
      minVersion: null,
      expiresAtMs: Date.now() + 60_000,
    });

    const decision = await run(`Bearer ${await token()}`);

    expect(decision).toEqual({
      status: 401,
      headers: { 'www-authenticate': STALE },
    });
  });

  it('rejects malformed Authorization headers with 401', async () => {
    const valid = await token();
    for (const header of [
      undefined,
      '',
      'Basic abc',
      'Bearer',
      'Bearer ',
      `Bearer ${valid} ${valid}`,
      `Bearer ${'a'.repeat(8192)}`,
      'Bearer not.a.jwt',
    ]) {
      const decision = await run(header);
      expect({ header: header?.slice(0, 20), decision }).toEqual({
        header: header?.slice(0, 20),
        decision: {
          status: 401,
          headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
        },
      });
    }
    expect((await run(`bearer ${valid}`)).status).toBe(200);
  });

  it('fails closed with 503 on /admin when the feed is stale, fails open elsewhere and reports it', async () => {
    staleForMs = 30_001;
    const bearer = `Bearer ${await token()}`;

    expect(await run(bearer, '/admin/users')).toEqual({
      status: 503,
      headers: { 'retry-after': '1' },
    });
    expect((await run(bearer, '/orders')).status).toBe(200);
    expect(failOpen).toEqual(['/orders']);
  });

  it('still returns 401 for a bad token while the feed is stale', async () => {
    staleForMs = Infinity;

    expect((await run('Bearer nope', '/admin/users')).status).toBe(401);
  });
});
