/**
 * In-memory revocation state held by every authz-agent and by auth-srv's own guard.
 * Version-based, not time-based: no clock skew between issuer and verifier.
 * Entries self-expire after the access-token TTL, because older tokens are dead by then anyway.
 * Nest-free: shared with the authz-agent.
 */
export type RevocationKind = 'user' | 'session' | 'membership' | 'org';

export type RevocationEntry = {
  readonly kind: RevocationKind;
  readonly subjectId: string;
  /** Tokens carrying a version below this are stale. `null` = revoked outright. */
  readonly minVersion: number | null;
  readonly expiresAtMs: number;
};

/** Claims the check needs; full JWT verification happens before it. */
export type RevocationClaims = {
  readonly sub: string;
  readonly sid: string;
  readonly mid?: string;
  readonly org?: string;
  /** user.token_version, membership.authz_version, organization.authz_epoch at mint time */
  readonly uv: number;
  readonly mv?: number;
  readonly ov?: number;
};

export type RevocationVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: `stale_${RevocationKind}` };

const isStricter = (
  entry: RevocationEntry,
  current: RevocationEntry,
): boolean =>
  current.minVersion !== null &&
  (entry.minVersion === null || entry.minVersion > current.minVersion);

export class RevocationMap {
  readonly #entries = new Map<string, RevocationEntry>();

  get size(): number {
    return this.#entries.size;
  }

  /**
   * Idempotent and order-independent: keeps the strictest entry (null beats any version) and
   * the latest expiry, so a late or duplicated delivery never weakens protection.
   */
  apply(entry: RevocationEntry): void {
    const key = `${entry.kind}:${entry.subjectId}`;
    const current = this.#entries.get(key);
    if (current === undefined) {
      this.#entries.set(key, entry);
      return;
    }
    const expiresAtMs = Math.max(entry.expiresAtMs, current.expiresAtMs);
    const strictest = isStricter(entry, current) ? entry : current;
    this.#entries.set(key, { ...strictest, expiresAtMs });
  }

  check(claims: RevocationClaims, nowMs: number): RevocationVerdict {
    if (this.#isStale('session', claims.sid, undefined, nowMs))
      return { ok: false, reason: 'stale_session' };
    if (this.#isStale('user', claims.sub, claims.uv, nowMs))
      return { ok: false, reason: 'stale_user' };
    if (
      claims.mid !== undefined &&
      this.#isStale('membership', claims.mid, claims.mv, nowMs)
    )
      return { ok: false, reason: 'stale_membership' };
    if (
      claims.org !== undefined &&
      this.#isStale('org', claims.org, claims.ov, nowMs)
    )
      return { ok: false, reason: 'stale_org' };
    return { ok: true };
  }

  /** Called every few seconds; keeps the map at "revocations of the last TTL window" size. */
  prune(nowMs: number): number {
    let removed = 0;
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAtMs <= nowMs) {
        this.#entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  #isStale(
    kind: RevocationKind,
    id: string,
    tokenVersion: number | undefined,
    nowMs: number,
  ): boolean {
    const entry = this.#entries.get(`${kind}:${id}`);
    if (entry === undefined || entry.expiresAtMs <= nowMs) return false;
    if (entry.minVersion === null) return true;
    return tokenVersion === undefined || tokenVersion < entry.minVersion;
  }
}
