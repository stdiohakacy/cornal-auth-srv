import { Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { DataSource } from 'typeorm';
import type { Clock } from '#src/shared/application/ports.js';
import { AUDIT_POLICY } from '../domain/audit-policy.js';
import { detachCutoff, partitionsToEnsure } from '../domain/partition-plan.js';

export type PartitionReport = {
  readonly created: string[];
  readonly detached: string[];
  readonly failed: string[];
  readonly defaultRows: number;
};

/** Identifiers below are interpolated into DDL: only names we build from this pattern are used. */
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/**
 * `worker` role (SD§2.3). Monthly partitions in UTC: the current month and the next two exist at
 * all times; those older than 13 months are DETACHED (never dropped: ops archive them). Rows in
 * the default partition mean a month was missing when they arrived, so it is reported at error
 * level. Idempotent and lock-free: every worker may run it at the same time.
 */
export class AuditPartitionJob implements OnApplicationBootstrap {
  readonly #logger = new Logger(AuditPartitionJob.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly clock: Clock,
    private readonly table = 'audit_logs',
  ) {
    if (!IDENTIFIER.test(table)) throw new Error(`Bad table name ${table}`);
  }

  onApplicationBootstrap(): void {
    void this.run().catch((error: unknown) =>
      this.#logger.error({ err: error }, 'audit partition maintenance failed'),
    );
  }

  @Interval('audit-partitions', AUDIT_POLICY.partitionCheckIntervalMs)
  async scheduled(): Promise<void> {
    await this.run();
  }

  async run(): Promise<PartitionReport> {
    const now = this.clock.now();
    const created: string[] = [];
    const detached: string[] = [];
    const failed: string[] = [];

    const before = await this.#attached();
    const present = new Set(before.map((p) => p.name));
    for (const month of partitionsToEnsure(
      now,
      AUDIT_POLICY.partitionsAhead,
      this.table,
    )) {
      if (present.has(month.name)) continue;
      try {
        await this.dataSource.query(
          `CREATE TABLE IF NOT EXISTS ${month.name} PARTITION OF ${this.table}
             FOR VALUES FROM ('${month.from} 00:00:00+00') TO ('${month.to} 00:00:00+00')`,
        );
        created.push(month.name);
      } catch (error) {
        if (await this.#isAttached(month.name)) continue; // a concurrent run created it
        failed.push(month.name);
        this.#logger.error(
          { err: error, partition: month.name },
          'could not create audit partition (rows for that month in the default partition?)',
        );
      }
    }

    const cutoff = new Date(
      `${detachCutoff(now, AUDIT_POLICY.retentionMonths)}T00:00:00Z`,
    );
    for (const partition of before) {
      if (partition.to === null || partition.to > cutoff) continue;
      try {
        await this.dataSource.query(
          `ALTER TABLE ${this.table} DETACH PARTITION ${partition.name}`,
        );
        detached.push(partition.name);
      } catch (error) {
        if (!(await this.#isAttached(partition.name))) continue; // a concurrent run detached it
        failed.push(partition.name);
        this.#logger.error(
          { err: error, partition: partition.name },
          'could not detach audit partition',
        );
      }
    }

    const [{ n: defaultRows }]: [{ n: number }] = await this.dataSource.query(
      `SELECT count(*)::int AS n FROM ${this.table}_default`,
    );
    if (defaultRows > 0)
      this.#logger.error(
        { rows: defaultRows, table: `${this.table}_default` },
        'audit rows landed in the default partition: a monthly partition was missing',
      );
    if (created.length + detached.length > 0)
      this.#logger.log(
        `audit partitions: created ${created.join(', ') || '-'}; detached ${detached.join(', ') || '-'}`,
      );
    return { created, detached, failed, defaultRows };
  }

  /** Attached monthly partitions with their bounds (the default partition has none). */
  async #attached(): Promise<{ name: string; to: Date | null }[]> {
    // the upper bound is parsed by PostgreSQL, so the session time zone cannot shift it
    const rows: { name: string; to: Date | null }[] =
      await this.dataSource.query(
        `SELECT c.relname AS name,
              (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'TO \\(''([^'']+)''\\)'))[1]::timestamptz AS to
         FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = $1::regclass`,
        [this.table],
      );
    return rows.filter((row) => IDENTIFIER.test(row.name));
  }

  async #isAttached(name: string): Promise<boolean> {
    return (await this.#attached()).some((p) => p.name === name);
  }
}
