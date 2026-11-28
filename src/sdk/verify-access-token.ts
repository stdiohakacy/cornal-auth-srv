import type { KeyObject } from 'node:crypto';
import { type JWTPayload, type JWTVerifyGetKey, jwtVerify } from 'jose';
import type { RevocationClaims } from './revocation-map.js';

/**
 * Verifies a cornal access token locally (auth-srv guard, authz-agent, downstream services).
 * Nest-free: part of the future `@cornal/authz` package.
 */

/** RFC 9068 access-token media type, so ID tokens or other JWTs are never accepted as access tokens. */
export const ACCESS_TOKEN_TYPE = 'at+jwt';
export const ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS = 30;

export type VerifiedOrg = {
  readonly id: string;
  readonly mid: string;
  /** membership.authz_version */
  readonly mv: number;
  /** organization.authz_epoch */
  readonly ov: number;
  /** permission-catalog version used to encode pbits */
  readonly pcv: number;
  readonly pbits: string;
};

export type VerifiedAccessToken = {
  readonly sub: string;
  readonly sid: string;
  readonly uv: number;
  readonly amr: readonly string[];
  /** epoch seconds */
  readonly authTime: number;
  /** epoch seconds */
  readonly exp: number;
  readonly org?: VerifiedOrg;
};

export type AccessTokenKeys = CryptoKey | KeyObject | JWTVerifyGetKey;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/** undefined for anything not issued by cornal-auth and still valid (signature, iss, aud, exp, alg, typ). */
export async function verifyAccessToken(
  token: string,
  keys: AccessTokenKeys,
  options: { readonly issuer: string; readonly audience: string },
): Promise<VerifiedAccessToken | undefined> {
  let payload: JWTPayload;
  try {
    const verifyOptions = {
      issuer: options.issuer,
      audience: options.audience,
      algorithms: ['ES256'],
      typ: ACCESS_TOKEN_TYPE,
      clockTolerance: ACCESS_TOKEN_CLOCK_TOLERANCE_SECONDS,
    };
    ({ payload } =
      typeof keys === 'function'
        ? await jwtVerify(token, keys, verifyOptions)
        : await jwtVerify(token, keys, verifyOptions));
  } catch {
    return undefined; // bad signature, unknown kid, wrong iss/aud/typ, expired, malformed
  }
  const { sub, sid, uv, amr, auth_time: authTime, exp } = payload;
  if (
    typeof sub !== 'string' ||
    typeof sid !== 'string' ||
    typeof uv !== 'number' ||
    !isStringArray(amr) ||
    typeof authTime !== 'number' ||
    typeof exp !== 'number'
  ) {
    return undefined;
  }
  const org = readOrgClaims(payload);
  if (org === null) return undefined; // partial org claims: not a token we issued
  return { sub, sid, uv, amr, authTime, exp, ...(org ? { org } : {}) };
}

/** All six org claims, none of them (undefined), or a malformed mix (null). */
function readOrgClaims(payload: JWTPayload): VerifiedOrg | undefined | null {
  const { org, mid, mv, ov, pcv, pbits } = payload;
  if ([org, mid, mv, ov, pcv, pbits].every((value) => value === undefined))
    return undefined;
  if (
    typeof org === 'string' &&
    typeof mid === 'string' &&
    typeof mv === 'number' &&
    typeof ov === 'number' &&
    typeof pcv === 'number' &&
    typeof pbits === 'string'
  ) {
    return { id: org, mid, mv, ov, pcv, pbits };
  }
  return null;
}

/** The versions RevocationMap compares; org fields only for org-scoped tokens. */
export function revocationClaimsOf(
  token: VerifiedAccessToken,
): RevocationClaims {
  const { sub, sid, uv, org } = token;
  if (org === undefined) return { sub, sid, uv };
  return { sub, sid, uv, mid: org.mid, org: org.id, mv: org.mv, ov: org.ov };
}
