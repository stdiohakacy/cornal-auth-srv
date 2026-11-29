import type { DataSource } from 'typeorm';
import { first } from '#src/shared/domain/guard.js';
import { isUniqueViolation } from '#src/shared/infrastructure/persistence/pg-errors.js';
import type { TransactionContext } from '#src/shared/infrastructure/persistence/transaction-context.js';
import type { FederatedIdentityRepository } from '../application/ports.js';
import {
  FederatedIdentity,
  type FederatedIdentityId,
  type Provider,
} from '../domain/federated-identity.js';
import { ExternalIdentityTakenError } from '../domain/federation.errors.js';

type IdentityRow = {
  id: string;
  user_id: string;
  provider: Provider;
  provider_subject: string;
  email: string | null;
  email_verified: boolean;
  linked_at: Date;
  last_used_at: Date | null;
};

const COLUMNS =
  'id, user_id, provider, provider_subject, email, email_verified, linked_at, last_used_at';

/** `identities` (migration 0001). No version column: profile updates are last-write-wins. */
export class TypeOrmFederatedIdentityRepository implements FederatedIdentityRepository {
  constructor(
    private readonly dataSource: DataSource,
    private readonly tx: TransactionContext,
  ) {}

  async findBySubject(
    provider: Provider,
    subject: string,
  ): Promise<FederatedIdentity | undefined> {
    const rows = await this.#query(
      `SELECT ${COLUMNS} FROM identities WHERE provider = $1 AND provider_subject = $2`,
      [provider, subject],
    );
    return first(rows);
  }

  async findById(
    id: FederatedIdentityId,
  ): Promise<FederatedIdentity | undefined> {
    return first(
      await this.#query(`SELECT ${COLUMNS} FROM identities WHERE id = $1`, [
        id,
      ]),
    );
  }

  listByUser(userId: string): Promise<FederatedIdentity[]> {
    return this.#query(
      `SELECT ${COLUMNS} FROM identities WHERE user_id = $1 ORDER BY linked_at, id`,
      [userId],
    );
  }

  async save(identity: FederatedIdentity): Promise<void> {
    const manager = this.tx.requireManager();
    const s = identity.snapshot;
    if (identity.version === 0) {
      try {
        await manager.query(
          `INSERT INTO identities (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            identity.id,
            s.userId,
            s.provider,
            s.subject,
            s.email,
            s.emailVerified,
            s.linkedAt,
            s.lastUsedAt,
          ],
        );
      } catch (error) {
        if (isUniqueViolation(error, 'identities_provider_subject_uq'))
          throw new ExternalIdentityTakenError();
        throw error;
      }
    } else {
      await manager.query(
        `UPDATE identities SET email = $2, email_verified = $3, last_used_at = $4 WHERE id = $1`,
        [identity.id, s.email, s.emailVerified, s.lastUsedAt],
      );
    }
    identity.markPersisted();
    this.tx.track(identity);
  }

  async remove(identity: FederatedIdentity): Promise<void> {
    await this.tx
      .requireManager()
      .query('DELETE FROM identities WHERE id = $1', [identity.id]);
    this.tx.track(identity);
  }

  async #query(
    sql: string,
    params: readonly unknown[],
  ): Promise<FederatedIdentity[]> {
    const manager = this.tx.active?.manager ?? this.dataSource.manager;
    const rows: IdentityRow[] = await manager.query(sql, [...params]);
    return rows.map((row) =>
      // trusted boundary: ids we generated
      FederatedIdentity.reconstitute(row.id as FederatedIdentityId, {
        userId: row.user_id,
        provider: row.provider,
        subject: row.provider_subject,
        email: row.email,
        emailVerified: row.email_verified,
        linkedAt: row.linked_at,
        lastUsedAt: row.last_used_at,
      }),
    );
  }
}
