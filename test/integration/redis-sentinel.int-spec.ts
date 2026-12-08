import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import {
  createRedisClient,
  redisOptionsFrom,
} from '../../src/shared/infrastructure/redis/redis-connection.js';

/**
 * Needs `docker compose --profile sentinel up -d --wait`; runs only with TEST_SENTINEL=1 (it
 * fails over a shared test pair). The sentinel announces container hostnames; natMap maps them
 * to the ports published on this host — in a cluster the names resolve directly.
 */
const NAT_MAP = {
  'redis-s1:6379': { host: '127.0.0.1', port: 6391 },
  'redis-s2:6379': { host: '127.0.0.1', port: 6392 },
};
const ENV = {
  REDIS_URL: 'redis://ignored:6379/0',
  REDIS_SENTINELS: '127.0.0.1:26379',
  REDIS_SENTINEL_NAME: 'auth',
};

describe.runIf(process.env['TEST_SENTINEL'] === '1')(
  'Redis through Sentinel (integration)',
  () => {
    let client: Redis;
    const sentinel = new Redis({ port: 26379, lazyConnect: true });
    const masterName = async () =>
      (
        (await sentinel.call(
          'SENTINEL',
          'get-master-addr-by-name',
          'auth',
        )) as string[]
      )[0];

    beforeAll(async () => {
      await sentinel.connect();
      const target = redisOptionsFrom(ENV);
      if (!('options' in target)) throw new Error('expected sentinel options');
      client = createRedisClient(
        ENV,
        { maxRetriesPerRequest: 1 },
        { natMap: NAT_MAP },
      );
    });

    afterAll(() => {
      client.disconnect();
      sentinel.disconnect();
    });

    it('a Sentinel-configured client reaches the primary named by the sentinels', async () => {
      await client.set('sentinel:probe', 'one');

      expect(await client.get('sentinel:probe')).toBe('one');
      const role = (await client.call('ROLE')) as unknown[];
      expect(role[0]).toBe('master');
    });

    it('after SENTINEL FAILOVER the same client writes to the new primary within 10 s', async () => {
      const before = await masterName();

      await sentinel.call('SENTINEL', 'FAILOVER', 'auth');
      const start = Date.now();
      let written = false;
      while (Date.now() - start < 10_000) {
        try {
          await client.set('sentinel:after-failover', String(Date.now()));
          if ((await masterName()) !== before) {
            written = true;
            break;
          }
        } catch {
          // during the switch: READONLY or a dropped connection
        }
        await sleep(200);
      }

      console.info(
        `sentinel failover: client writing to the new primary after ${Date.now() - start} ms`,
      );
      expect(written).toBe(true);
      expect(await masterName()).not.toBe(before);
      const role = (await client.call('ROLE')) as unknown[];
      expect(role[0]).toBe('master');
    }, 30_000);
  },
);
