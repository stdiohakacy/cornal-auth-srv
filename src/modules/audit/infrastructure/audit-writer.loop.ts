import { setTimeout as sleep } from 'node:timers/promises';
import {
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { AppMetrics } from '#src/shared/infrastructure/metrics/app-metrics.js';
import { AUDIT_POLICY } from '../domain/audit-policy.js';
import type { WriteAuditBatchUseCase } from '../application/write-audit-batch.use-case.js';

/** `worker` role: drains the audit stream batch after batch until shutdown. */
export class AuditWriterLoop
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  readonly #logger = new Logger(AuditWriterLoop.name);
  #stopped = false;
  #failures = 0;
  #running: Promise<void> | undefined;

  constructor(
    private readonly batch: WriteAuditBatchUseCase,
    private readonly enabled: boolean,
    private readonly metrics?: AppMetrics,
  ) {}

  onApplicationBootstrap(): void {
    if (this.enabled) this.#running = this.#loop();
  }

  async onApplicationShutdown(): Promise<void> {
    this.#stopped = true;
    await this.#running;
  }

  /** One batch; returns how long to wait before the next one (0 = go on at once). */
  async tick(): Promise<number> {
    try {
      const { fetched, written } = await this.batch.execute();
      this.#failures = 0;
      this.metrics?.auditRowsWritten.inc(written);
      return fetched === 0 ? AUDIT_POLICY.idleBackoffMs : 0;
    } catch (error) {
      this.metrics?.auditBatchFailures.inc();
      const wait = Math.min(
        AUDIT_POLICY.idleBackoffMs * 2 ** this.#failures,
        AUDIT_POLICY.maxBackoffMs,
      );
      this.#failures += 1;
      // one line per backoff step, not one per second for the whole outage
      if (wait < AUDIT_POLICY.maxBackoffMs || this.#failures % 10 === 0)
        this.#logger.error(
          { err: error, retryInMs: wait },
          'audit batch failed; retrying',
        );
      return wait;
    }
  }

  async #loop(): Promise<void> {
    while (!this.#stopped) {
      const wait = await this.tick();
      if (wait > 0) await sleep(wait);
    }
  }
}
