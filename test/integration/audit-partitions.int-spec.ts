import { randomUUIDv7 } from 'node:crypto';
import type { TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AuditPartitionJob } from '../../src/modules/audit/infrastructure/audit-partition.job.js';
import { createPersistenceApp } from './support/persistence-app.js';

/** A partitioned twin of audit_logs: the job never touches the real table's partitions here. */
const TABLE = 'it_audit_logs';
const at = (iso: string) => ({ now: () => new Date(iso) });

describe('AuditPartitionJob (integration)', () => {
  let moduleRef: TestingModule;
  let db: DataSource;
  const job = (iso: string) => new AuditPartitionJob(db, at(iso), TABLE);
  const attached = async (): Promise<string[]> =>
    (
      (await db.query(
        `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
          WHERE i.inhparent = 'it_audit_logs'::regclass ORDER BY 1`,
      )) as { relname: string }[]
    ).map((r) => r.relname);
  const exists = async (name: string) =>
    (
      (await db.query('SELECT to_regclass($1) AS t', [name])) as {
        t: string | null;
      }[]
    )[0]?.t !== null;
  const defaultRow = (iso: string) =>
    db.query(
      `INSERT INTO it_audit_logs (id, occurred_at, action, outcome) VALUES ($1, $2, 'test.default', 'success')`,
      [randomUUIDv7(), iso],
    );

  beforeAll(async () => {
    moduleRef = await createPersistenceApp();
    db = moduleRef.get(DataSource);
    await db.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
    await db.query(
      `CREATE TABLE ${TABLE} (
         id uuid NOT NULL, occurred_at timestamptz NOT NULL, action text NOT NULL, outcome text NOT NULL,
         PRIMARY KEY (id, occurred_at)
       ) PARTITION BY RANGE (occurred_at)`,
    );
    await db.query(
      `CREATE TABLE ${TABLE}_default PARTITION OF ${TABLE} DEFAULT`,
    );
  });

  afterEach(async () => {
    await db.query(`DELETE FROM ${TABLE}`);
    const tables: { relname: string }[] = await db.query(
      `SELECT relname FROM pg_class WHERE relname ~ '^it_audit_logs_[0-9]{4}_[0-9]{2}$' AND relkind = 'r'`,
    );
    for (const { relname } of tables)
      await db.query(`DROP TABLE IF EXISTS "${relname}"`);
  });

  afterAll(async () => {
    await db.query(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
    await moduleRef.close();
  });

  it('creates the current and the next two partitions, idempotently', async () => {
    const first = await job('2031-01-10T00:00:00Z').run();

    expect(first.created).toEqual([
      'it_audit_logs_2031_01',
      'it_audit_logs_2031_02',
      'it_audit_logs_2031_03',
    ]);
    expect(first.failed).toEqual([]);
    expect(await attached()).toEqual(
      expect.arrayContaining([
        'it_audit_logs_2031_01',
        'it_audit_logs_2031_03',
      ]),
    );
    expect((await job('2031-01-20T00:00:00Z').run()).created).toEqual([]);
  });

  it('detaches partitions older than 13 months and keeps the table', async () => {
    await db.query(
      `CREATE TABLE it_audit_logs_2029_06 PARTITION OF it_audit_logs FOR VALUES FROM ('2029-06-01') TO ('2029-07-01')`,
    );
    await db.query(
      `CREATE TABLE it_audit_logs_2029_07 PARTITION OF it_audit_logs FOR VALUES FROM ('2029-07-01') TO ('2029-08-01')`,
    );

    // cutoff at 2030-08 is 2029-07-01: June ends on it, July does not
    const report = await job('2030-08-15T00:00:00Z').run();

    expect(report.detached).toEqual(['it_audit_logs_2029_06']);
    expect(await attached()).not.toContain('it_audit_logs_2029_06');
    expect(await attached()).toContain('it_audit_logs_2029_07');
    expect(await exists('it_audit_logs_2029_06')).toBe(true);
  });

  it('alerts when the default partition holds rows', async () => {
    await defaultRow('2040-01-15T00:00:00Z');

    expect((await job('2031-05-01T00:00:00Z').run()).defaultRows).toBe(1);
  });

  it('a month blocked by rows in the default partition is reported, the others are created', async () => {
    await defaultRow('2033-02-10T00:00:00Z');

    const report = await job('2033-01-05T00:00:00Z').run();

    expect(report.failed).toEqual(['it_audit_logs_2033_02']);
    expect(report.created).toEqual([
      'it_audit_logs_2033_01',
      'it_audit_logs_2033_03',
    ]);
    expect(report.defaultRows).toBe(1);
  });

  it('two concurrent runs both succeed', async () => {
    const reports = await Promise.all([
      job('2034-01-02T00:00:00Z').run(),
      job('2034-01-02T00:00:00Z').run(),
    ]);

    expect(reports.flatMap((r) => r.failed)).toEqual([]);
    expect(await attached()).toEqual(
      expect.arrayContaining([
        'it_audit_logs_2034_01',
        'it_audit_logs_2034_02',
        'it_audit_logs_2034_03',
      ]),
    );
  });
});
