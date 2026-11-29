import { randomUUIDv7 } from 'node:crypto';
import type { TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { ListOrgAuditUseCase } from '../../src/modules/audit/application/list-org-audit.use-case.js';
import {
  ORG_PAGE_SQL,
  PgAuditLogReader,
} from '../../src/modules/audit/infrastructure/pg-audit-log-reader.js';
import { READ_DATA_SOURCE } from '../../src/shared/infrastructure/persistence/read-data-source.js';
import { createPersistenceApp } from './support/persistence-app.js';

describe('org audit query (integration)', () => {
  let moduleRef: TestingModule;
  let db: DataSource;
  let list: ListOrgAuditUseCase;

  async function insert(
    orgId: string | null,
    occurredAt: Date,
    action = 'organization.role_created',
  ): Promise<string> {
    const id = randomUUIDv7();
    await db.query(
      `INSERT INTO audit_logs (id, occurred_at, org_id, action, outcome, ip) VALUES ($1, $2, $3, $4, 'success', '203.0.113.5')`,
      [id, occurredAt, orgId, action],
    );
    return id;
  }
  async function all(orgId: string, limit: number) {
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const result = await list.execute({
        orgId,
        limit,
        ...(cursor ? { cursor } : {}),
      });
      if (!result.ok) throw result.error;
      ids.push(...result.value.entries.map((e) => e.id));
      if (result.value.nextCursor === null) return ids;
      cursor = result.value.nextCursor;
    }
    throw new Error('did not end');
  }

  beforeAll(async () => {
    moduleRef = await createPersistenceApp();
    db = moduleRef.get(DataSource);
    list = new ListOrgAuditUseCase(
      new PgAuditLogReader(moduleRef.get<DataSource>(READ_DATA_SOURCE)),
    );
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('pages an org newest first and stops', async () => {
    const org = randomUUIDv7();
    const base = Date.now();
    const ids = [];
    for (let i = 0; i < 5; i += 1)
      ids.push(await insert(org, new Date(base - i * 1000)));

    const first = await list.execute({ orgId: org, limit: 2 });

    expect(first.ok && first.value.entries.map((e) => e.id)).toEqual(
      ids.slice(0, 2),
    );
    expect(first.ok && first.value.entries[0]).toMatchObject({
      action: 'organization.role_created',
      outcome: 'success',
      ip: '203.0.113.5',
    });
    expect(await all(org, 2)).toEqual(ids);
  });

  it('ties on occurred_at are paged by id without gaps', async () => {
    const org = randomUUIDv7();
    const at = new Date();
    const ids = [];
    for (let i = 0; i < 5; i += 1) ids.push(await insert(org, at));

    const paged = await all(org, 2);

    expect(paged).toHaveLength(5);
    expect(new Set(paged)).toEqual(new Set(ids));
  });

  it('other orgs and org-less rows are excluded', async () => {
    const org = randomUUIDv7();
    const mine = await insert(org, new Date());
    await insert(randomUUIDv7(), new Date());
    await insert(null, new Date(), 'session.login_failed');

    expect(await all(org, 50)).toEqual([mine]);
  });

  it('the plan uses audit_logs_org_idx', async () => {
    const childIndexes = (
      (await db.query(
        `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
          WHERE i.inhparent = 'audit_logs_org_idx'::regclass`,
      )) as { relname: string }[]
    ).map((r) => r.relname);
    expect(childIndexes.length).toBeGreaterThan(0);

    const used = await db.transaction(async (manager) => {
      await manager.query('SET LOCAL enable_seqscan = off');
      const names: string[] = [];
      for (const params of [
        [randomUUIDv7(), null, null, 50],
        [randomUUIDv7(), new Date(), randomUUIDv7(), 50],
      ]) {
        const [{ 'QUERY PLAN': plan }]: [{ 'QUERY PLAN': unknown }] =
          await manager.query(`EXPLAIN (FORMAT JSON) ${ORG_PAGE_SQL}`, params);
        const walk = (node: unknown): void => {
          if (typeof node !== 'object' || node === null) return;
          for (const [key, value] of Object.entries(node)) {
            if (key === 'Index Name' && typeof value === 'string')
              names.push(value);
            else walk(value);
          }
        };
        walk(plan);
      }
      return names;
    });

    expect(used.some((name) => childIndexes.includes(name))).toBe(true);
    expect(used.filter((name) => childIndexes.includes(name)).length).toBe(
      used.length,
    );
  });
});
