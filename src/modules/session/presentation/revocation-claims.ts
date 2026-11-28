import type { RevocationClaims } from '#src/sdk/revocation-map.js';
import type { AccessClaims } from '../application/ports.js';

/** The versions RevocationMap compares; org fields only for org-scoped tokens. */
export function revocationClaimsOf(claims: AccessClaims): RevocationClaims {
  const { sub, sid, uv, org } = claims;
  if (org === undefined) return { sub, sid, uv };
  return {
    sub,
    sid,
    uv,
    mid: org.membershipId,
    org: org.orgId,
    mv: org.mv,
    ov: org.ov,
  };
}
