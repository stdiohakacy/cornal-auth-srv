import type { AccessClaims } from '../application/ports.js';
import { revocationClaimsOf } from './revocation-claims.js';

const base: AccessClaims = {
  sub: 'u1',
  sid: 's1',
  uv: 3,
  amr: ['pwd'],
  authTime: new Date('2026-01-01T00:00:00Z'),
};

describe('revocationClaimsOf', () => {
  it('maps a user-only token without org fields', () => {
    expect(revocationClaimsOf(base)).toEqual({ sub: 'u1', sid: 's1', uv: 3 });
  });

  it('maps org claims to mid/org/mv/ov', () => {
    expect(
      revocationClaimsOf({
        ...base,
        org: {
          orgId: 'o1',
          membershipId: 'm1',
          mv: 7,
          ov: 2,
          pcv: 1,
          pbits: 'AA',
        },
      }),
    ).toEqual({
      sub: 'u1',
      sid: 's1',
      uv: 3,
      mid: 'm1',
      org: 'o1',
      mv: 7,
      ov: 2,
    });
  });
});
