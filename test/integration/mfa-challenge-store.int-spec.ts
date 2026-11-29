import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import { RedisMfaChallengeStore } from '../../src/modules/session/infrastructure/redis-mfa-challenge-store.js';
import { createTestRedis } from './support/redis.js';

const CHALLENGE = { userId: 'u1', tokenVersion: 3 };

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
});
