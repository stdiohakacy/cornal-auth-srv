import type { DataSource } from 'typeorm';
import type { AuditRow } from '../application/audit-record.js';
import type { AuditLogWriter } from '../application/ports.js';

/**
 * One statement per batch: arrays + unnest, so 500 rows are 11 parameters, not 5 500. Idempotent
 * (`audit_logs.id` = outbox message id). Auto-committed: the rows are acked only after it returns.
 */
export class PgAuditLogWriter implements AuditLogWriter {
  constructor(private readonly dataSource: DataSource) {}

  async insertMany(rows: readonly AuditRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    const inserted: { id: string }[] = await this.dataSource.query(
      `INSERT INTO audit_logs
         (id, occurred_at, org_id, actor_user_id, subject_user_id, action, outcome,
          ip, user_agent, request_id, metadata)
       SELECT * FROM unnest(
         $1::uuid[], $2::timestamptz[], $3::uuid[], $4::uuid[], $5::uuid[], $6::text[],
         $7::text[], $8::inet[], $9::text[], $10::text[], $11::jsonb[])
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        rows.map((r) => r.id),
        rows.map((r) => r.occurredAt),
        rows.map((r) => r.orgId),
        rows.map((r) => r.actorUserId),
        rows.map((r) => r.subjectUserId),
        rows.map((r) => r.action),
        rows.map((r) => r.outcome),
        rows.map((r) => r.ip),
        rows.map((r) => r.userAgent),
        rows.map((r) => r.requestId),
        rows.map((r) => JSON.stringify(r.metadata)),
      ],
    );
    return inserted.length;
  }
}
