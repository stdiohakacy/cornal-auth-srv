import {
  fakeMessage,
  InMemoryAuditLog,
  QueueFeed,
} from './audit.test-support.js';
import { WriteAuditBatchUseCase } from './write-audit-batch.use-case.js';

const envelope = (n: number) => ({
  id: `01938a4c-0000-7000-8000-${String(n).padStart(12, '0')}`,
  topic: 'audit.session.started',
  createdAt: Date.UTC(2026, 10, 29),
  headers: {},
  payload: { payload: {} },
});

function setup() {
  const feed = new QueueFeed();
  const log = new InMemoryAuditLog();
  return { feed, log, useCase: new WriteAuditBatchUseCase(feed, log) };
}

describe('WriteAuditBatchUseCase', () => {
  it('stores the batch, then acks it', async () => {
    const { feed, log, useCase } = setup();
    feed.queue.push(fakeMessage(envelope(1)), fakeMessage(envelope(2)));
    const messages = [...feed.queue];

    expect(await useCase.execute()).toEqual({
      fetched: 2,
      written: 2,
      terminated: 0,
    });
    expect(log.rows.size).toBe(2);
    expect(messages.map((m) => m.settled)).toEqual(['ack', 'ack']);
  });

  it('asks for at most 500 messages within 200 ms', async () => {
    const { feed, useCase } = setup();
    for (let i = 0; i < 501; i += 1) feed.queue.push(fakeMessage(envelope(i)));

    expect((await useCase.execute()).fetched).toBe(500);
    expect(feed.requests).toEqual([{ max: 500, expiresMs: 200 }]);
    expect(feed.queue).toHaveLength(1);
  });

  it('terminates malformed messages and still stores the rest', async () => {
    const { feed, log, useCase } = setup();
    const poison = fakeMessage({ nope: true });
    const good = fakeMessage(envelope(3));
    feed.queue.push(poison, good);

    expect(await useCase.execute()).toEqual({
      fetched: 2,
      written: 1,
      terminated: 1,
    });
    expect([poison.settled, good.settled]).toEqual(['term', 'ack']);
    expect(log.rows.size).toBe(1);
  });

  it('an insert failure naks every valid message and rethrows', async () => {
    const { feed, log, useCase } = setup();
    log.failNext = true;
    const messages = [fakeMessage(envelope(4)), fakeMessage(envelope(5))];
    feed.queue.push(...messages);

    await expect(useCase.execute()).rejects.toThrow('db down');
    expect(messages.map((m) => m.settled)).toEqual(['nak', 'nak']);
  });

  it('a redelivered message is acked without a second row', async () => {
    const { feed, log, useCase } = setup();
    feed.queue.push(fakeMessage(envelope(6)));
    await useCase.execute();
    const again = fakeMessage(envelope(6));
    feed.queue.push(again);

    expect((await useCase.execute()).written).toBe(0);
    expect(again.settled).toBe('ack');
    expect(log.rows.size).toBe(1);
  });

  it('an empty fetch does nothing', async () => {
    const { useCase } = setup();

    expect(await useCase.execute()).toEqual({
      fetched: 0,
      written: 0,
      terminated: 0,
    });
  });
});
