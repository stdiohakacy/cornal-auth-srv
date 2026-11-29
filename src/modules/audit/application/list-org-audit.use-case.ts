import { ok, type Result } from '#src/shared/domain/result.js';
import type { InvalidCursorError } from '../domain/audit.errors.js';
import { decodeCursor, encodeCursor } from './audit-cursor.js';
import type { AuditLogEntry, AuditLogReader } from './ports.js';

export const DEFAULT_AUDIT_PAGE = 50;

/** An org's audit log, newest first, keyset-paginated (stable under concurrent inserts). */
export class ListOrgAuditUseCase {
  constructor(private readonly reader: AuditLogReader) {}

  async execute(input: {
    orgId: string;
    limit?: number;
    cursor?: string;
  }): Promise<
    Result<
      { entries: AuditLogEntry[]; nextCursor: string | null },
      InvalidCursorError
    >
  > {
    const limit = input.limit ?? DEFAULT_AUDIT_PAGE;
    let before;
    if (input.cursor !== undefined) {
      const decoded = decodeCursor(input.cursor);
      if (!decoded.ok) return decoded;
      before = decoded.value;
    }
    // one extra row tells whether another page exists
    const rows = await this.reader.pageForOrg({
      orgId: input.orgId,
      limit: limit + 1,
      ...(before ? { before } : {}),
    });
    const entries = rows.slice(0, limit);
    const last = entries.at(-1);
    return ok({
      entries,
      nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
    });
  }
}
