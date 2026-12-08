import { randomUUIDv7 } from 'node:crypto';
import { jetstreamManager } from '@nats-io/jetstream';
import type { OutboxMessage } from '@nestjs/outbox';
import type { TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import type { AuditLogWriter } from '../../src/modules/audit/application/ports.js';
import { WriteAuditBatchUseCase } from '../../src/modules/audit/application/write-audit-batch.use-case.js';
import { JetStreamAuditFeed } from '../../src/modules/audit/infrastructure/jetstream-audit-feed.js';
import { PgAuditLogWriter } from '../../src/modules/audit/infrastructure/pg-audit-log-writer.js';
import { JetStreamTransport } from '../../src/shared/infrastructure/nats/jetstream.transport.js';
import { NatsClient } from '../../src/shared/infrastructure/nats/nats-client.js';
import { testNatsUrl } from './support/nats.js';
import { createPersistenceApp } from './support/persistence-app.js';

const USER = randomUUIDv7();

const message = (
  over: Partial<OutboxMessage> = {},
  ip = '198.51.100.7',
): OutboxMessage => {
  const id = randomUUIDv7();
  return {
    id,
    topic: 'audit.session.started',
    payload: {
      id: randomUUIDv7(),
      type: 'session.started',
      aggregateType: 'Session',
      aggregateId: randomUUIDv7(),
      occurredAt: new Date().toISOString(),
      payload: { userId: USER, amr: ['pwd'] },
    },
    headers: { 'x-request-id': 'req-w', 'x-ip': ip },
    key: null,
    createdAt: Date.now(),
    availableAt: Date.now(),
    attempts: 0,
    lastError: null,
    ...over,
  };
};

describe('Audit writer (integration, NATS + PG)', () => {
  const stream = `AUDIT_TEST_${randomUUIDv7().replaceAll('-', '').slice(-12)}`;
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let client: NatsClient;
  let transport: JetStreamTransport;
  let feed: JetStreamAuditFeed;
  let pg: PgAuditLogWriter;
  const publish = (m: OutboxMessage) =>
    transport.publish(m, { signal: new AbortController().signal });
  const rowsOf = async (ids: string[]) =>
    (await dataSource.query(
      'SELECT id, action, outcome, ip, subject_user_id FROM audit_logs WHERE id = ANY($1)',
      [ids],
    )) as { id: string; action: string; ip: string | null }[];
  /** Batches until the stream is drained (the consumer may still hold older test messages). */
  const drain = async (useCase: WriteAuditBatchUseCase) => {
    for (let i = 0; i < 20; i += 1)
      if ((await useCase.execute()).fetched === 0) return;
  };

  beforeAll(async () => {
    moduleRef = await createPersistenceApp();
    dataSource = moduleRef.get(DataSource);
    client = new NatsClient(
      [testNatsUrl()],
      stream,
      `${stream.toLowerCase()}.`,
    );
    transport = new JetStreamTransport(client);
    feed = new JetStreamAuditFeed(client);
    pg = new PgAuditLogWriter(dataSource);
  });

  afterAll(async () => {
    const jsm = await jetstreamManager(await client.connection());
    await jsm.streams.delete(stream);
    await client.close();
    await moduleRef.close();
  });

  it('writes a batch from NATS into audit_logs', async () => {
    const batch = [message(), message(), message()];
    for (const m of batch) await publish(m);

    await drain(new WriteAuditBatchUseCase(feed, pg));

    const rows = await rowsOf(batch.map((m) => m.id));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      action: 'session.started',
      outcome: 'success',
      ip: '198.51.100.7',
      subject_user_id: USER,
    });
  });

  it('running twice over the same message keeps one row', async () => {
    const m = message();
    await publish(m);
    await drain(new WriteAuditBatchUseCase(feed, pg));
    // outside the broker's dedupe window: same audit id, new Nats-Msg-Id
    const js = await client.jetstream();
    await js.publish(
      client.subjectOf(m.topic),
      JSON.stringify({
        id: m.id,
        topic: m.topic,
        headers: m.headers,
        createdAt: m.createdAt,
        payload: m.payload,
      }),
      { msgID: randomUUIDv7() },
    );

    await drain(new WriteAuditBatchUseCase(feed, pg));

    expect(await rowsOf([m.id])).toHaveLength(1);
  });

  it('poison message is terminated, the batch still lands (bad ip → NULL)', async () => {
    const js = await client.jetstream();
    await js.publish(client.subjectOf('audit.session.started'), 'not json');
    const bad = message({}, 'not-an-ip');
    await publish(bad);

    await drain(new WriteAuditBatchUseCase(feed, pg));

    expect(await rowsOf([bad.id])).toMatchObject([{ ip: null }]);
    const jsm = await jetstreamManager(await client.connection());
    const info = await jsm.consumers.info(stream, 'audit-writer');
    expect(info.num_ack_pending).toBe(0);
    expect(info.num_pending).toBe(0);
  });

  it('insert failure naks the batch; the retry writes once', async () => {
    const m = message();
    await publish(m);
    let failed = false;
    const flaky: AuditLogWriter = {
      insertMany: async (rows) => {
        if (!failed) {
          failed = true;
          throw new Error('db down');
        }
        return pg.insertMany(rows);
      },
    };
    const useCase = new WriteAuditBatchUseCase(feed, flaky);

    await expect(useCase.execute()).rejects.toThrow('db down');
    await drain(useCase);

    expect(await rowsOf([m.id])).toHaveLength(1);
  });
});
