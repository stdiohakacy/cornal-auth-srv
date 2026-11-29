import { ServiceBusyError } from '../../src/shared/domain/service-busy.error.js';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import type { PendingAuthorization } from '../../src/modules/federation/application/ports.js';
import { RedisOidcStateStore } from '../../src/modules/federation/infrastructure/redis-oidc-state-store.js';
import { createTestRedis } from './support/redis.js';

const PENDING: PendingAuthorization = {
  nonce: 'n-1',
  codeVerifier: 'v-1',
  bindingHash: 'b-1',
  intent: { kind: 'link', userId: 'u1' },
};

const keyOf = (state: string) =>
  `oidc:state:${createHash('sha256').update(state).digest('hex')}`;

describe('RedisOidcStateStore (integration)', () => {
  let redis: Redis;
  let store: RedisOidcStateStore;

  beforeAll(async () => {
    redis = createTestRedis();
    await redis.connect();
    store = new RedisOidcStateStore(redis);
  });

  afterAll(() => {
    redis.disconnect();
  });

  it('round-trips', async () => {
    await store.save('state-rt', PENDING, 60_000);

    expect(await store.consume('state-rt')).toEqual(PENDING);
  });

  it('consume is single use', async () => {
    await store.save(
      'state-once',
      { ...PENDING, intent: { kind: 'login' } },
      60_000,
    );

    expect(await store.consume('state-once')).toBeDefined();
    expect(await store.consume('state-once')).toBeUndefined();
  });

  it('expires after the ttl', async () => {
    await store.save('state-ttl', PENDING, 50);
    await sleep(120);

    expect(await store.consume('state-ttl')).toBeUndefined();
  });

  it('stores only the hash of the state', async () => {
    await store.save('state-hash', PENDING, 60_000);

    expect(await redis.keys('*state-hash*')).toEqual([]);
    expect(await redis.exists(keyOf('state-hash'))).toBe(1);
  });

  it('reads a malformed value as unknown', async () => {
    await redis.set(keyOf('state-bad'), '{"nonce":1}', 'PX', 60_000);

    expect(await store.consume('state-bad')).toBeUndefined();
  });

  it('save/consume throw ServiceBusyError when Redis is unreachable', async () => {
    const down = createTestRedis('redis://127.0.0.1:1/0');
    down.on('error', () => undefined);
    const offline = new RedisOidcStateStore(down);

    await expect(offline.save('s', PENDING, 1000)).rejects.toBeInstanceOf(
      ServiceBusyError,
    );
    await expect(offline.consume('s')).rejects.toBeInstanceOf(ServiceBusyError);
    down.disconnect();
  });
});
