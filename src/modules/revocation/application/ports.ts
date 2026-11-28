import type { RevocationEntry } from '#src/contracts/revocation.schemas.js';

export const REVOCATION_SNAPSHOT_READER = Symbol('REVOCATION_SNAPSHOT_READER');
export interface RevocationSnapshotReader {
  /** Entries that still expire after `now`, oldest first. */
  live(now: Date): Promise<RevocationEntry[]>;
}
