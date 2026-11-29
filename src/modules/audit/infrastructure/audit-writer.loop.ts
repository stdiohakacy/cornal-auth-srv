import { setTimeout as sleep } from 'node:timers/promises';
import {
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { AUDIT_POLICY } from '../domain/audit-policy.js';
import type { WriteAuditBatchUseCase } from '../application/write-audit-batch.use-case.js';

/** `worker` role: drains the audit stream batch after batch until shutdown. */
export class AuditWriterLoop
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  readonly #logger = new Logger(AuditWriterLoop.name);
  #stopped = false;
  #running: Promise<void> | undefined;

  constructor(
    private readonly batch: WriteAuditBatchUseCase,
    private readonly enabled: boolean,
  ) {}

  onApplicationBootstrap(): void {
    if (this.enabled) this.#running = this.#loop();
  }

  async onApplicationShutdown(): Promise<void> {
    this.#stopped = true;
    await this.#running;
  }

  async #loop(): Promise<void> {
    while (!this.#stopped) {
      try {
        const { fetched } = await this.batch.execute();
        if (fetched === 0) await sleep(AUDIT_POLICY.idleBackoffMs);
      } catch (error) {
        this.#logger.error({ err: error }, 'audit batch failed; retrying');
        await sleep(AUDIT_POLICY.idleBackoffMs);
      }
    }
  }
}
