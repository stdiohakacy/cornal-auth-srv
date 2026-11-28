import type { Clock, RevocationIssuer } from '#src/shared/application/ports.js';
import type { DomainEvent } from '#src/shared/domain/domain-event.js';
import type { RevocationRequest } from '#src/shared/domain/revocation.js';
import type { TransactionContext } from '#src/shared/infrastructure/persistence/transaction-context.js';
import { revocationIssued } from '../domain/revocation-issued.js';

/** An event source that hands its one event to the UoW exactly once. */
const once = (event: DomainEvent) => {
  let pending: readonly DomainEvent[] = [event];
  return {
    pullEvents: (): readonly DomainEvent[] => {
      const events = pending;
      pending = [];
      return events;
    },
  };
};

/**
 * Inserts into `revocation_events` and queues `revocation.issued` in the caller's transaction:
 * the revocation exists exactly when the change that caused it commits.
 */
export class TypeOrmRevocationIssuer implements RevocationIssuer {
  constructor(
    private readonly tx: TransactionContext,
    private readonly clock: Clock,
    private readonly accessTtlMs: number,
  ) {}

  async issue(request: RevocationRequest): Promise<void> {
    const manager = this.tx.requireManager();
    const event = revocationIssued(request, this.clock.now(), this.accessTtlMs);
    const { kind, subjectId, minVersion, reason, expiresAt } = event.payload;
    await manager.query(
      `INSERT INTO revocation_events (kind, subject_id, min_version, reason, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [kind, subjectId, minVersion, reason, expiresAt],
    );
    this.tx.track(once(event));
  }
}
