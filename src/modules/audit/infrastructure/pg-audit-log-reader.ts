import type { DataSource } from 'typeorm';
import type { AuditOutcome } from '../application/audit-record.js';
import type {
  AuditKeyset,
  AuditLogEntry,
  AuditLogReader,
} from '../application/ports.js';

type Row = {
  id: string;
  occurred_at: Date;
  action: string;
  outcome: AuditOutcome;
  actor_user_id: string | null;
  subject_user_id: string | null;
  ip: string | null;
  user_agent: string | null;
  metadata: Record<string, unknown>;
};

/** `org_id = $1 … ORDER BY occurred_at DESC` is the shape audit_logs_org_idx is built for. */
export const ORG_PAGE_SQL = `
  SELECT id, occurred_at, action, outcome, actor_user_id, subject_user_id,
         host(ip) AS ip, user_agent, metadata
    FROM audit_logs
   WHERE org_id = $1
     AND ($2::timestamptz IS NULL OR (occurred_at, id) < ($2::timestamptz, $3::uuid))
   ORDER BY occurred_at DESC, id DESC
   LIMIT $4`;

/** Runs on the read DataSource (replica when configured). */
export class PgAuditLogReader implements AuditLogReader {
  constructor(private readonly dataSource: DataSource) {}

  async pageForOrg(input: {
    orgId: string;
    limit: number;
    before?: AuditKeyset;
  }): Promise<AuditLogEntry[]> {
    const rows: Row[] = await this.dataSource.query(ORG_PAGE_SQL, [
      input.orgId,
      input.before?.occurredAt ?? null,
      input.before?.id ?? null,
      input.limit,
    ]);
    return rows.map((row) => ({
      id: row.id,
      occurredAt: row.occurred_at,
      action: row.action,
      outcome: row.outcome,
      actorUserId: row.actor_user_id,
      subjectUserId: row.subject_user_id,
      ip: row.ip,
      userAgent: row.user_agent,
      metadata: row.metadata,
    }));
  }
}
