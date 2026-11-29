import { randomUUIDv7 } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { Outbox } from '@nestjs/outbox';
import type { DataSource, EntityManager } from 'typeorm';
import type {
  AuditEntry,
  AuditRecorder,
  Clock,
} from '#src/shared/application/ports.js';
import type { RequestContext } from '../request-context/request-context.js';
import type { AppMetrics } from '../metrics/app-metrics.js';
import { auditHeaders, auditTopic } from './audit-message.js';

/**
 * Audit for events without an aggregate (failed logins). The payload has the same shape as a
 * domain event, plus `outcome`, so the audit writer maps both the same way. One short transaction
 * (the outbox requires one) with a single insert; no NATS call in the request path.
 */
export class OutboxAuditRecorder implements AuditRecorder {
  readonly #logger = new Logger(OutboxAuditRecorder.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly outbox: Outbox<EntityManager>,
    private readonly request: RequestContext,
    private readonly clock: Clock,
    private readonly metrics?: AppMetrics,
  ) {}

  async record(entry: AuditEntry): Promise<void> {
    const id = randomUUIDv7();
    try {
      await this.dataSource.transaction(async (manager) => {
        await this.outbox.add(manager, {
          id,
          topic: auditTopic(entry.action),
          key: null,
          headers: auditHeaders(this.request.current()),
          payload: {
            id,
            type: entry.action,
            aggregateType: null,
            aggregateId: null,
            occurredAt: this.clock.now().toISOString(),
            outcome: entry.outcome,
            payload: {
              ...entry.metadata,
              ...(entry.subjectUserId ? { userId: entry.subjectUserId } : {}),
              ...(entry.orgId ? { orgId: entry.orgId } : {}),
            },
          },
        });
      });
      this.outbox.notify();
      if (entry.action === 'session.login_failed') {
        const reason = entry.metadata?.['reason'];
        this.metrics?.loginFailures.inc({
          reason: typeof reason === 'string' ? reason : 'unknown',
        });
      }
    } catch (error) {
      this.#logger.error(
        { err: error, action: entry.action },
        'audit entry lost: outbox write failed',
      );
    }
  }
}
