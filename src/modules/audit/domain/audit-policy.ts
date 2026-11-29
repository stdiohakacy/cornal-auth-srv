import { HOUR_MS, SECOND_MS } from '#src/shared/domain/duration.js';

/** SD§3.3: batches of at most 500 rows or 200 ms, whichever comes first. */
export const AUDIT_POLICY = {
  batchSize: 500,
  batchWaitMs: 200,
  /** Pause after an empty fetch or an error, so an idle writer does not spin. */
  idleBackoffMs: SECOND_MS,
  /** Consecutive failures double the wait, up to this (NATS or PG outage). */
  maxBackoffMs: 30 * SECOND_MS,
  /** SD§2.3: monthly partitions; the current month and this many ahead always exist. */
  partitionsAhead: 2,
  /** Partitions older than this many months are detached (ops archive or drop them). */
  retentionMonths: 13,
  partitionCheckIntervalMs: HOUR_MS,
} as const;
