import type { DataSource } from 'typeorm';
import { ConcurrencyConflictError } from '#src/shared/domain/concurrency-conflict.error.js';
import { first } from '#src/shared/domain/guard.js';
import type { TransactionContext } from '#src/shared/infrastructure/persistence/transaction-context.js';
import type { MfaFactorRepository } from '../application/ports.js';
import { MfaFactor, type MfaFactorId } from '../domain/mfa-factor.js';

type FactorRow = {
  id: string;
  user_id: string;
  key_id: string;
  secret_ciphertext: Buffer;
  confirmed_at: Date | null;
  created_at: Date;
};

const COLUMNS =
  'id, user_id, key_id, secret_ciphertext, confirmed_at, created_at';

export class TypeOrmMfaFactorRepository implements MfaFactorRepository {
  constructor(
    private readonly dataSource: DataSource,
    private readonly tx: TransactionContext,
  ) {}

  confirmedOf(userId: string): Promise<MfaFactor | undefined> {
    return this.#one(
      `SELECT ${COLUMNS} FROM mfa_factors
       WHERE user_id = $1 AND type = 'totp' AND confirmed_at IS NOT NULL`,
      userId,
    );
  }

  pendingOf(userId: string): Promise<MfaFactor | undefined> {
    return this.#one(
      `SELECT ${COLUMNS} FROM mfa_factors
       WHERE user_id = $1 AND type = 'totp' AND confirmed_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      userId,
    );
  }

  async deletePendingOf(userId: string): Promise<void> {
    await this.tx
      .requireManager()
      .query(
        `DELETE FROM mfa_factors WHERE user_id = $1 AND confirmed_at IS NULL`,
        [userId],
      );
  }

  /** Insert when new; the only later change is confirmation, guarded by `confirmed_at IS NULL`. */
  async save(factor: MfaFactor): Promise<void> {
    const manager = this.tx.requireManager();
    if (factor.version === 0) {
      const { keyId, ciphertext } = factor.sealed;
      await manager.query(
        `INSERT INTO mfa_factors (id, user_id, type, secret_ciphertext, key_id, confirmed_at, created_at)
         VALUES ($1, $2, 'totp', $3, $4, $5, $6)`,
        [
          factor.id,
          factor.userId,
          Buffer.from(ciphertext),
          keyId,
          factor.confirmedAt,
          factor.createdAt,
        ],
      );
    } else {
      const [, affected]: [unknown, number] = await manager.query(
        `UPDATE mfa_factors SET confirmed_at = $2 WHERE id = $1 AND confirmed_at IS NULL`,
        [factor.id, factor.confirmedAt],
      );
      if (affected !== 1)
        throw new ConcurrencyConflictError('MfaFactor', factor.id);
    }
    factor.markPersisted();
    this.tx.track(factor);
  }

  async remove(factor: MfaFactor): Promise<void> {
    await this.tx
      .requireManager()
      .query('DELETE FROM mfa_factors WHERE id = $1', [factor.id]);
    this.tx.track(factor);
  }

  async consumeStep(factorId: MfaFactorId, step: number): Promise<boolean> {
    const [, affected]: [unknown, number] = await this.tx
      .requireManager()
      .query(
        `UPDATE mfa_factors SET last_used_step = $2 WHERE id = $1 AND last_used_step < $2`,
        [factorId, step],
      );
    return affected === 1;
  }

  async #one(sql: string, userId: string): Promise<MfaFactor | undefined> {
    const manager = this.tx.active?.manager ?? this.dataSource.manager;
    const row = first<FactorRow>(await manager.query(sql, [userId]));
    return row
      ? MfaFactor.reconstitute(row.id as MfaFactorId, {
          // trusted boundary: ids we generated
          userId: row.user_id,
          keyId: row.key_id,
          ciphertext: Uint8Array.from(row.secret_ciphertext),
          confirmedAt: row.confirmed_at,
          createdAt: row.created_at,
        })
      : undefined;
  }
}
