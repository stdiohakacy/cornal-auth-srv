import { randomUUIDv7 } from 'node:crypto';
import type { Redis } from 'ioredis';
import { revocationIssued } from '../../src/modules/revocation/domain/revocation-issued.js';
import { RevocationFanoutConsumer } from '../../src/modules/revocation/infrastructure/revocation-fanout.consumer.js';
import { minutes } from '../../src/shared/domain/duration.js';
import type { RevocationRequest } from '../../src/shared/domain/revocation.js';
import { createTestRedis } from './support/redis.js';

const NOW = new Date('2026-01-01T00:00:00Z');
const event = (request: RevocationRequest) =>
  revocationIssued(request, NOW, minutes(10));

describe('RevocationFanoutConsumer (integration)', () => {
  let redis: Redis;
  let subscriber: Redis;
  let stream: string;
  let consumer: RevocationFanoutConsumer;

  beforeEach(async () => {
    redis = createTestRedis();
    subscriber = createTestRedis();
    await Promise.all([redis.connect(), subscriber.connect()]);
    stream = `revocations-test-${randomUUIDv7()}`;
    consumer = new RevocationFanoutConsumer(redis, stream);
  });

  afterEach(async () => {
    await redis.del(stream);
    redis.disconnect();
    subscriber.disconnect();
  });

  /** Subscribes; `next` resolves with the next message on the channel. */
  const listen = async (): Promise<{ next: Promise<unknown> }> => {
    await subscriber.subscribe(stream);
    return {
      next: new Promise((resolve) =>
        subscriber.once('message', (_channel: string, message: string) =>
          resolve(JSON.parse(message)),
        ),
      ),
    };
  };

  it('appends to the stream and publishes the same entry', async () => {
    const subjectId = randomUUIDv7();
    const received = await listen();

    await consumer.fanOut(
      event({
        kind: 'membership',
        subjectId,
        minVersion: 7,
        reason: 'member_changed',
      }),
    );

    const entries = await redis.xrange(stream, '-', '+');
    expect(entries).toHaveLength(1);
    const fields = Object.fromEntries(
      (entries[0]?.[1] ?? []).flatMap((value, i, all) =>
        i % 2 === 0 ? [[value, all[i + 1]]] : [],
      ),
    );
    const expiresAtMs = NOW.getTime() + minutes(11);
    expect(fields).toEqual({
      kind: 'membership',
      subjectId,
      minVersion: '7',
      expiresAtMs: String(expiresAtMs),
      issuedAtMs: String(NOW.getTime()),
      reason: 'member_changed',
    });
    expect(await received.next).toEqual({
      kind: 'membership',
      subjectId,
      minVersion: 7,
      expiresAtMs,
      issuedAtMs: NOW.getTime(),
    });
  });

  it('encodes an outright revocation as an empty minVersion and JSON null', async () => {
    const received = await listen();

    await consumer.fanOut(
      event({
        kind: 'session',
        subjectId: randomUUIDv7(),
        minVersion: null,
        reason: 'logout',
      }),
    );

    const [entry] = await redis.xrange(stream, '-', '+');
    const fields = entry?.[1] ?? [];
    expect(fields[fields.indexOf('minVersion') + 1]).toBe('');
    expect(await received.next).toMatchObject({ minVersion: null });
  });

  it('rejects a malformed payload without touching Redis', async () => {
    await expect(
      consumer.fanOut({ type: 'revocation.issued', payload: { kind: 'nope' } }),
    ).rejects.toThrow();
    expect(await redis.xlen(stream)).toBe(0);
  });
});
