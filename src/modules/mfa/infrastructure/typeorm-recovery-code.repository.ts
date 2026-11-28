import type { DataSource } from 'typeorm';
import type { TransactionContext } from '#src/shared/infrastructure/persistence/transaction-context.js';
import type { RecoveryCodeRepository } from '../application/ports.js';

export class TypeOrmRecoveryCodeRepository implements RecoveryCodeRepository {
  constructor(
    private readonly dataSource: DataSource,
    private readonly tx: TransactionContext,
  ) {}

  async replaceAll(
    userId: string,
    hashes: readonly Uint8Array[],
  ): Promise<void> {
    const manager = this.tx.requireManager();
    await manager.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [
      userId,
    ]);
    if (hashes.length === 0) return;
    await manager.query(
      `INSERT INTO mfa_recovery_codes (user_id, code_hash)
       SELECT $1, unnest($2::bytea[])`,
      [userId, hashes.map((hash) => Buffer.from(hash))],
    );
  }

  async consume(userId: string, hash: Uint8Array): Promise<boolean> {
    const [, affected]: [unknown, number] = await this.tx
      .requireManager()
      .query(
        `UPDATE mfa_recovery_codes SET used_at = now()
         WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL`,
        [userId, Buffer.from(hash)],
      );
    return affected === 1;
  }

  async remaining(userId: string): Promise<number> {
    const manager = this.tx.active?.manager ?? this.dataSource.manager;
    const [row]: [{ count: number }] = await manager.query(
      `SELECT count(*)::int AS count FROM mfa_recovery_codes
       WHERE user_id = $1 AND used_at IS NULL`,
      [userId],
    );
    return row.count;
  }
}
