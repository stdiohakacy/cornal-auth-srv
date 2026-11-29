import { Logger } from '@nestjs/common';
import { Gauge, type Registry } from 'prom-client';
import type { DataSource } from 'typeorm';
import { MINUTE_MS } from '#src/shared/domain/duration.js';

const logger = new Logger('OutboxMetrics');
let lastWarningAt = 0;

/** One bounded count; -1 (and a warning at most once a minute) when the database cannot answer. */
async function countOrMinusOne(
  dataSource: DataSource,
  table: 'messages' | 'dead_letters',
): Promise<number> {
  try {
    return await dataSource.transaction(async (manager) => {
      // a scrape must never hang on a locked or slow table
      await manager.query(`SET LOCAL statement_timeout = '1s'`);
      const [{ n }]: [{ n: number }] = await manager.query(
        `SELECT count(*)::int AS n FROM nest_outbox.${table}`,
      );
      return n;
    });
  } catch (error) {
    if (Date.now() - lastWarningAt > MINUTE_MS) {
      lastWarningAt = Date.now();
      logger.warn(
        `outbox gauges unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return -1;
  }
}

/**
 * Outbox backlog and dead letters, counted on scrape. Registered in the worker role only, so
 * one pod per scrape interval pays the two counts, not every pod.
 */
export function registerOutboxGauges(
  registry: Registry,
  dataSource: DataSource,
): void {
  new Gauge({
    name: 'auth_outbox_pending_messages',
    help: 'Messages waiting in the outbox (-1: database unreachable)',
    registers: [registry],
    async collect() {
      this.set(await countOrMinusOne(dataSource, 'messages'));
    },
  });
  new Gauge({
    name: 'auth_outbox_dead_letters',
    help: 'Dead-lettered outbox messages; > 0 needs a look (-1: database unreachable)',
    registers: [registry],
    async collect() {
      this.set(await countOrMinusOne(dataSource, 'dead_letters'));
    },
  });
}
