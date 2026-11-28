import { Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { DataSource } from 'typeorm';
import { minutes } from '#src/shared/domain/duration.js';

export const CLEANUP_BATCH = 10_000;

/**
 * `worker` role. Expired revocations can no longer match a live token (their TTL covers the
 * access token's), so they only cost snapshot and index size. Idempotent: every worker may run
 * it, no lock needed. A single statement per batch, no aggregate, no events: outside uow.run().
 */
export class RevocationCleanupJob {
  readonly #logger = new Logger(RevocationCleanupJob.name);

  constructor(private readonly dataSource: DataSource) {}

  @Interval('revocation-cleanup', minutes(5))
  async run(): Promise<number> {
    let total = 0;
    for (;;) {
      const [, deleted]: [unknown, number] = await this.dataSource.query(
        `DELETE FROM revocation_events WHERE seq IN (
           SELECT seq FROM revocation_events WHERE expires_at <= now()
           ORDER BY seq LIMIT $1)`,
        [CLEANUP_BATCH],
      );
      total += deleted;
      if (deleted < CLEANUP_BATCH) break;
    }
    if (total > 0) this.#logger.log(`Deleted ${total} expired revocations`);
    return total;
  }
}
