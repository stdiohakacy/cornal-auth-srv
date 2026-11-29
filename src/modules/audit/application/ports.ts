import type { AuditOutcome, AuditRow } from './audit-record.js';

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

/** What an org admin sees of one audit row. */
export type AuditLogEntry = {
  readonly id: string;
  readonly occurredAt: Date;
  readonly action: string;
  readonly outcome: AuditOutcome;
  readonly actorUserId: string | null;
  readonly subjectUserId: string | null;
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly metadata: Record<string, unknown>;
};

export type AuditKeyset = { readonly occurredAt: Date; readonly id: string };

export const AUDIT_LOG_READER = Symbol('AUDIT_LOG_READER');
export interface AuditLogReader {
  /** Newest first, strictly before `before` when given (keyset on occurred_at, id). */
  pageForOrg(input: {
    orgId: string;
    limit: number;
    before?: AuditKeyset;
  }): Promise<AuditLogEntry[]>;
}
