import { RevocationMap } from './revocation-map.js';

describe('RevocationMap', () => {
  const claims = {
    sub: 'u1',
    sid: 's1',
    mid: 'm1',
    org: 'o1',
    uv: 3,
    mv: 7,
    ov: 2,
  };

  it('rejects tokens minted before a membership change, accepts re-minted ones', () => {
    const map = new RevocationMap();
    map.apply({
      kind: 'membership',
      subjectId: 'm1',
      minVersion: 8,
      expiresAtMs: 10_000,
    });
    expect(map.check(claims, 0)).toEqual({
      ok: false,
      reason: 'stale_membership',
    });
    expect(map.check({ ...claims, mv: 8 }, 0)).toEqual({ ok: true });
  });

  it('is order-independent and lets a revoked session win', () => {
    const map = new RevocationMap();
    map.apply({
      kind: 'user',
      subjectId: 'u1',
      minVersion: 5,
      expiresAtMs: 10_000,
    });
    map.apply({
      kind: 'user',
      subjectId: 'u1',
      minVersion: 4,
      expiresAtMs: 10_000,
    }); // late, older event
    expect(map.check({ ...claims, uv: 4 }, 0).ok).toBe(false);
    map.apply({
      kind: 'session',
      subjectId: 's1',
      minVersion: null,
      expiresAtMs: 10_000,
    });
    expect(map.check({ ...claims, uv: 9 }, 0)).toEqual({
      ok: false,
      reason: 'stale_session',
    });
  });

  it('forgets entries after the token TTL window', () => {
    const map = new RevocationMap();
    map.apply({
      kind: 'org',
      subjectId: 'o1',
      minVersion: 3,
      expiresAtMs: 1_000,
    });
    expect(map.check(claims, 999).ok).toBe(false);
    expect(map.prune(1_000)).toBe(1);
    expect(map.check(claims, 1_000).ok).toBe(true);
  });

  it('keeps the later expiry when a stricter entry arrives first-expiring', () => {
    const map = new RevocationMap();
    map.apply({
      kind: 'user',
      subjectId: 'u1',
      minVersion: 4,
      expiresAtMs: 10_000,
    });
    map.apply({
      kind: 'user',
      subjectId: 'u1',
      minVersion: 5,
      expiresAtMs: 5_000,
    });

    expect(map.check({ ...claims, uv: 4 }, 7_000)).toEqual({
      ok: false,
      reason: 'stale_user',
    });
  });

  it('is idempotent for duplicates', () => {
    const map = new RevocationMap();
    const entry = {
      kind: 'membership',
      subjectId: 'm1',
      minVersion: 8,
      expiresAtMs: 10_000,
    } as const;
    map.apply(entry);
    map.apply(entry);

    expect(map.size).toBe(1);
    expect(map.check(claims, 0).ok).toBe(false);
  });

  it('checks membership and org only for org-scoped tokens', () => {
    const map = new RevocationMap();
    map.apply({
      kind: 'membership',
      subjectId: 'm1',
      minVersion: 99,
      expiresAtMs: 10_000,
    });
    map.apply({
      kind: 'org',
      subjectId: 'o1',
      minVersion: 99,
      expiresAtMs: 10_000,
    });

    expect(map.check({ sub: 'u1', sid: 's1', uv: 3 }, 0)).toEqual({ ok: true });
  });
});
