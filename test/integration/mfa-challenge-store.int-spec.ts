import { ServiceBusyError } from '../../src/shared/domain/service-busy.error.js';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import { RedisMfaChallengeStore } from '../../src/modules/session/infrastructure/redis-mfa-challenge-store.js';
import { createTestRedis } from './support/redis.js';

const CHALLENGE = { userId: 'u1', tokenVersion: 3, amr: ['pwd'] };

describe('RedisMfaChallengeStore (integration)', () => {
  let redis: Redis;
  let store: RedisMfaChallengeStore;

  beforeAll(async () => {
    redis = createTestRedis();
    await redis.connect();
    store = new RedisMfaChallengeStore(redis);
  });

  afterAll(() => {
    redis.disconnect();
  });

  it('returns the challenge for the right fingerprint', async () => {
    const { challengeId, expiresInSeconds } = await store.create({
      ...CHALLENGE,
      fingerprint: 'fp',
    });

    expect(expiresInSeconds).toBe(300);
    expect(await store.attempt(challengeId, 'fp')).toEqual(CHALLENGE);
    expect(await store.attempt('unknown', 'fp')).toBeUndefined();
  });

  it('counts a wrong fingerprint as a failed attempt', async () => {
    const { challengeId } = await store.create({
      ...CHALLENGE,
      fingerprint: 'fp',
    });

    expect(await store.attempt(challengeId, 'other')).toBeUndefined();
    for (let i = 0; i < 4; i += 1)
      expect(await store.attempt(challengeId, 'fp')).toEqual(CHALLENGE);
    expect(await store.attempt(challengeId, 'fp')).toBeUndefined();
  });

  it('expires after the TTL', async () => {
    const short = new RedisMfaChallengeStore(redis, { ttlMs: 1000 });
    const { challengeId } = await short.create({
      ...CHALLENGE,
      fingerprint: 'fp',
    });

    await sleep(1200);
    expect(await short.attempt(challengeId, 'fp')).toBeUndefined();
  });

  it('consume makes it single use', async () => {
    const { challengeId } = await store.create({
      ...CHALLENGE,
      fingerprint: 'fp',
    });

    await store.consume(challengeId);
    expect(await store.attempt(challengeId, 'fp')).toBeUndefined();
  });

  it('stores only the hash of the challenge id', async () => {
    const { challengeId } = await store.create({
      ...CHALLENGE,
      fingerprint: 'fp',
    });
    const keys = await redis.keys('mfa:challenge:*');

    expect(keys.length).toBeGreaterThan(0);
    expect(keys.join(' ')).not.toContain(challengeId);
  });

  it('round-trips the first-factor amr', async () => {
    const { challengeId } = await store.create({
      userId: 'u2',
      tokenVersion: 1,
      amr: ['fed'],
      fingerprint: 'fp',
    });

    expect(await store.attempt(challengeId, 'fp')).toEqual({
      userId: 'u2',
      tokenVersion: 1,
      amr: ['fed'],
    });
  });

  it('reads a challenge written without amr (pre-Phase-9) as a password login', async () => {
    const { challengeId } = await store.create({
      ...CHALLENGE,
      fingerprint: 'fp',
    });
    const key = `mfa:challenge:${createHash('sha256').update(challengeId).digest('hex')}`;
    expect(await redis.hdel(key, 'amr')).toBe(1);

    expect(await store.attempt(challengeId, 'fp')).toEqual(CHALLENGE);
  });

  it('attempt/create/consume throw ServiceBusyError when Redis is unreachable', async () => {
    const down = createTestRedis('redis://127.0.0.1:1/0');
    down.on('error', () => undefined);
    const offline = new RedisMfaChallengeStore(down);

    await expect(
      offline.create({ ...CHALLENGE, fingerprint: 'fp' }),
    ).rejects.toBeInstanceOf(ServiceBusyError);
    await expect(offline.attempt('x', 'fp')).rejects.toBeInstanceOf(
      ServiceBusyError,
    );
    await expect(offline.consume('x')).rejects.toBeInstanceOf(ServiceBusyError);
    down.disconnect();
  });
});
