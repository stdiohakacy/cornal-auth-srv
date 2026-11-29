import type { AuditRow } from './audit-record.js';

/** A message pulled from the audit stream. Settle each one exactly once. */
export type FeedMessage = {
  readonly data: unknown;
  ack(): void;
  /** Redeliver later (the batch could not be stored). */
  nak(): void;
  /** Never redeliver (poison message). */
  term(): void;
};

export const AUDIT_FEED = Symbol('AUDIT_FEED');
export interface AuditFeed {
  /** Up to `max` messages, waiting at most `expiresMs` for them. */
  fetch(max: number, expiresMs: number): Promise<FeedMessage[]>;
}

export const AUDIT_LOG_WRITER = Symbol('AUDIT_LOG_WRITER');
export interface AuditLogWriter {
  /** One multi-row insert; existing ids are skipped. Returns the rows actually inserted. */
  insertMany(rows: readonly AuditRow[]): Promise<number>;
}
