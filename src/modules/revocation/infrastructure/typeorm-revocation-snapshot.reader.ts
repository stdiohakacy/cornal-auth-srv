import type { DataSource } from 'typeorm';
import type { RevocationEntry } from '#src/contracts/revocation.schemas.js';
import type { RevocationKind } from '#src/shared/domain/revocation.js';
import type { RevocationSnapshotReader } from '../application/ports.js';

type Row = {
  kind: RevocationKind; // CHECK constraint on revocation_events.kind
  subject_id: string;
  min_version: number | null;
  expires_at: Date;
};

export class TypeOrmRevocationSnapshotReader implements RevocationSnapshotReader {
  constructor(private readonly dataSource: DataSource) {}

  async live(now: Date): Promise<RevocationEntry[]> {
    const rows: Row[] = await this.dataSource.query(
      `SELECT kind, subject_id, min_version, expires_at
         FROM revocation_events WHERE expires_at > $1 ORDER BY seq`,
      [now],
    );
    return rows.map((row) => ({
      kind: row.kind,
      subjectId: row.subject_id,
      minVersion: row.min_version,
      expiresAt: row.expires_at.toISOString(),
    }));
  }
}
