import { SECOND_MS } from '#src/shared/domain/duration.js';

/** SD§3.3: batches of at most 500 rows or 200 ms, whichever comes first. */
export const AUDIT_POLICY = {
  batchSize: 500,
  batchWaitMs: 200,
  /** Pause after an empty fetch or an error, so an idle writer does not spin. */
  idleBackoffMs: SECOND_MS,
} as const;
