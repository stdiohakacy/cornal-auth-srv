import { AUDIT_POLICY } from '../domain/audit-policy.js';
import { type AuditRow, toAuditRow } from './audit-record.js';
import type { AuditFeed, AuditLogWriter, FeedMessage } from './ports.js';

export type BatchResult = {
  readonly fetched: number;
  readonly written: number;
  readonly terminated: number;
};

/**
 * One batch of the audit writer (SD§3.3): pull ≤ 500 messages within ≤ 200 ms, store them with a
 * single insert, ack only after it committed. A redelivered message hits ON CONFLICT DO NOTHING,
 * so every message ends as exactly one row.
 */
export class WriteAuditBatchUseCase {
  constructor(
    private readonly feed: AuditFeed,
    private readonly log: AuditLogWriter,
  ) {}

  async execute(): Promise<BatchResult> {
    const messages = await this.feed.fetch(
      AUDIT_POLICY.batchSize,
      AUDIT_POLICY.batchWaitMs,
    );
    const valid: { message: FeedMessage; row: AuditRow }[] = [];
    let terminated = 0;
    for (const message of messages) {
      const row = toAuditRow(message.data);
      if (row.ok) {
        valid.push({ message, row: row.value });
      } else {
        message.term();
        terminated += 1;
      }
    }
    if (valid.length === 0)
      return { fetched: messages.length, written: 0, terminated };

    let written: number;
    try {
      written = await this.log.insertMany(valid.map((v) => v.row));
    } catch (error) {
      for (const { message } of valid) message.nak();
      throw error;
    }
    for (const { message } of valid) message.ack();
    return { fetched: messages.length, written, terminated };
  }
}
