import type { RevocationMap } from '#src/sdk/revocation-map.js';
import {
  type AccessTokenKeys,
  revocationClaimsOf,
  verifyAccessToken,
} from '#src/sdk/verify-access-token.js';
import { isFailClosed } from './feed-policy.js';

export type AuthzRequest = {
  readonly authorization: string | undefined;
  readonly path: string;
};

export type AuthzDecision = {
  readonly status: 200 | 401 | 503;
  readonly headers: Record<string, string>;
};

export type AuthzDeps = {
  readonly keys: AccessTokenKeys;
  readonly issuer: string;
  readonly audience: string;
  readonly map: RevocationMap;
  readonly feedStaleForMs: (nowMs: number) => number;
  readonly staleAfterMs: number;
  readonly failClosedPrefixes: readonly string[];
  readonly nowMs: () => number;
  readonly onFailOpen: (path: string) => void;
};

/** A JWT this large is not ours; refuse before parsing it. */
const MAX_TOKEN_LENGTH = 4096;
const BEARER = /^bearer +(\S+)$/i;

const INVALID: AuthzDecision = {
  status: 401,
  headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
};
const STALE: AuthzDecision = {
  status: 401,
  headers: {
    'www-authenticate':
      'Bearer error="invalid_token", error_description="token_stale"',
  },
};
const FEED_UNAVAILABLE: AuthzDecision = {
  status: 503,
  headers: { 'retry-after': '1' },
};

/**
 * ext_authz decision (SD §1.2): verify → stale-feed policy → RevocationMap → 200 + x-cornal-*.
 * Verification comes first, so a bad token is a 401 whatever the feed state.
 */
export async function authorize(
  req: AuthzRequest,
  deps: AuthzDeps,
): Promise<AuthzDecision> {
  const raw = BEARER.exec(req.authorization ?? '')?.[1];
  if (raw === undefined || raw.length > MAX_TOKEN_LENGTH) return INVALID;
  const token = await verifyAccessToken(raw, deps.keys, {
    issuer: deps.issuer,
    audience: deps.audience,
  });
  if (token === undefined) return INVALID;

  const nowMs = deps.nowMs();
  if (deps.feedStaleForMs(nowMs) > deps.staleAfterMs) {
    if (isFailClosed(req.path, deps.failClosedPrefixes))
      return FEED_UNAVAILABLE;
    deps.onFailOpen(req.path);
  }
  if (!deps.map.check(revocationClaimsOf(token), nowMs).ok) return STALE;

  const headers: Record<string, string> = {
    'x-cornal-user': token.sub,
    'x-cornal-session': token.sid,
  };
  if (token.org !== undefined) {
    headers['x-cornal-org'] = token.org.id;
    headers['x-cornal-pcv'] = String(token.org.pcv);
    headers['x-cornal-pbits'] = token.org.pbits;
  }
  return { status: 200, headers };
}
