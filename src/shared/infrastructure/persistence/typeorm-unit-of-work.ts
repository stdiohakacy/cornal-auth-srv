import { Injectable } from '@nestjs/common';
import { randomUUIDv7 } from 'node:crypto';
import { Outbox } from '@nestjs/outbox';
import { DataSource, type EntityManager } from 'typeorm';
import type { UnitOfWork } from '#src/shared/application/ports.js';
import type { Err, Result } from '#src/shared/domain/result.js';
import { auditHeaders, auditTopic } from '../audit/audit-message.js';
import { RequestContext } from '../request-context/request-context.js';
import { AppMetrics } from '../metrics/app-metrics.js';
import { AuditedEvents } from './audited-events.js';
import { OutboxTopics } from './outbox-topics.js';
import { TransactionContext } from './transaction-context.js';

/** Thrown inside the transaction callback only to make TypeORM roll back; never escapes `run`. */
class RollbackSignal extends Error {
  constructor() {
    super('Unit of work rolled back by an err() result');
    this.name = 'RollbackSignal';
  }
}

@Injectable()
export class TypeOrmUnitOfWork implements UnitOfWork {
  constructor(
    private readonly dataSource: DataSource,
    private readonly tx: TransactionContext,
    private readonly outbox: Outbox<EntityManager>,
    private readonly request: RequestContext,
    private readonly topics: OutboxTopics,
    private readonly audited: AuditedEvents,
    private readonly metrics: AppMetrics,
  ) {}

  async run<T, E>(work: () => Promise<Result<T, E>>): Promise<Result<T, E>> {
    // Propagation REQUIRED: a nested run joins the outer transaction, which decides the outcome.
    if (this.tx.active) return work();

    let failure: Err<E> | undefined;
    try {
      const result = await this.dataSource.transaction((manager) =>
        this.tx.run(manager, async () => {
          const outcome = await work();
          if (!outcome.ok) {
            failure = outcome;
            throw new RollbackSignal();
          }
          await this.flushEvents(manager);
          return outcome;
        }),
      );
      this.outbox.notify();
      return result;
    } catch (error) {
      if (error instanceof RollbackSignal && failure !== undefined)
        return failure;
      throw error;
    }
  }

  /**
   * Writes the tracked aggregates' events to the outbox inside the same transaction: one local
   * message per published event (keyed by aggregate, ordered), plus one `audit.<type>` copy per
   * audited event (no key, so it never holds back the aggregate's queue; its id becomes the
   * audit_logs id).
   */
  private async flushEvents(manager: EntityManager): Promise<void> {
    const events = [...(this.tx.active?.tracked ?? [])].flatMap((aggregate) =>
      aggregate.pullEvents(),
    );
    const headers = auditHeaders(this.request.current());
    const messages = events.flatMap((event) => [
      ...(this.topics.isPublished(event.type)
        ? [
            {
              id: event.id,
              topic: event.type,
              key: event.aggregateId,
              payload: event,
              headers,
            },
          ]
        : []),
      ...(this.audited.isAudited(event.type)
        ? [
            {
              id: randomUUIDv7(),
              topic: auditTopic(event.type),
              key: null,
              payload: event,
              headers,
            },
          ]
        : []),
    ]);
    if (messages.length === 0) return;
    await this.outbox.add(manager, messages);
    for (const event of events)
      if (
        this.topics.isPublished(event.type) ||
        this.audited.isAudited(event.type)
      )
        this.metrics.domainEvents.inc({ type: event.type });
  }
}
