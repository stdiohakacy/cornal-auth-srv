/** What a revocation targets; matches the `revocation_events.kind` CHECK constraint. */
export type RevocationKind = 'user' | 'session' | 'membership' | 'org';

/**
 * Tokens of `subjectId` carrying a version below `minVersion` are stale (user.token_version,
 * membership.authz_version, organization.authz_epoch). `null` revokes outright (sessions,
 * removed memberships).
 */
export type RevocationRequest = {
  readonly kind: RevocationKind;
  readonly subjectId: string;
  readonly minVersion: number | null;
  readonly reason: string;
};
