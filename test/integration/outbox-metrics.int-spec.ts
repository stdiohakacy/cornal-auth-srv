import type { TestingModule } from '@nestjs/testing';
import { Registry } from 'prom-client';
import { DataSource } from 'typeorm';
import { registerOutboxGauges } from '../../src/shared/infrastructure/metrics/outbox-metrics.js';
import { integrationConfig } from './support/persistence-app.js';
import { createPersistenceApp } from './support/persistence-app.js';

const valueOf = async (registry: Registry, name: string) =>
  (await registry.getSingleMetric(name)?.get())?.values[0]?.value;

describe('outbox gauges (integration)', () => {
  let moduleRef: TestingModule;
  let db: DataSource;

  beforeAll(async () => {
    moduleRef = await createPersistenceApp();
    db = moduleRef.get(DataSource);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('count pending and dead-lettered messages', async () => {
    const registry = new Registry();
    registerOutboxGauges(registry, db);
    const [{ pending }]: [{ pending: number }] = await db.query(
      'SELECT count(*)::int AS pending FROM nest_outbox.messages',
    );
    const [{ dead }]: [{ dead: number }] = await db.query(
      'SELECT count(*)::int AS dead FROM nest_outbox.dead_letters',
    );

    expect(await valueOf(registry, 'auth_outbox_pending_messages')).toBe(
      pending,
    );
    expect(await valueOf(registry, 'auth_outbox_dead_letters')).toBe(dead);
  });

  it('report -1 when the database is unreachable, without hanging the scrape', async () => {
    const down = new DataSource({
      type: 'postgres',
      url: integrationConfig().DATABASE_URL.replace(/:\d+\//, ':1/'),
      connectTimeoutMS: 500,
    });
    const registry = new Registry();
    registerOutboxGauges(registry, down);
    const started = Date.now();

    const text = await registry.metrics();

    expect(Date.now() - started).toBeLessThan(2000);
    expect(text).toContain('auth_outbox_pending_messages -1');
    expect(text).toContain('auth_outbox_dead_letters -1');
  });
});
