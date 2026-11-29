import { randomUUIDv7 } from 'node:crypto';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TestingModule } from '@nestjs/testing';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import type { RevocationSnapshotReader } from '../../src/modules/revocation/application/ports.js';
import { RevocationFeed } from '../../src/modules/revocation/infrastructure/revocation-feed.js';
import { TypeOrmRevocationSnapshotReader } from '../../src/modules/revocation/infrastructure/typeorm-revocation-snapshot.reader.js';
import {
  type RevocationClaims,
  RevocationMap,
} from '../../src/sdk/revocation-map.js';
import { createPersistenceApp } from './support/persistence-app.js';
import { createTestRedis, testRedisUrl } from './support/redis.js';

const clock = { now: () => new Date() };
/** Captures warnings; the other levels are dropped. */
const warnings: string[] = [];
const logger = {
  log: () => {},
  warn: (message: string) => void warnings.push(message),
  debug: () => {},
};
const claimsFor = (over: Partial<RevocationClaims>): RevocationClaims => ({
  sub: randomUUIDv7(),
  sid: randomUUIDv7(),
  uv: 0,
  ...over,
});

/**
 * TCP proxy to Redis that can black-hole traffic without closing anything: a network partition
 * where the peer vanishes and no FIN/RST ever arrives.
 */
async function partitionableProxy(target: URL) {
  const sockets: Socket[] = [];
  let partitioned = false;
  const server: Server = createServer((client) => {
    sockets.push(client);
    if (partitioned) return; // accepted, never answered
    const upstream = connect(Number(target.port || 6379), target.hostname);
    sockets.push(upstream);
    client.on('data', (chunk) => {
      if (!partitioned) upstream.write(chunk);
    });
    upstream.on('data', (chunk) => {
      if (!partitioned) client.write(chunk);
    });
    client.on('error', () => undefined);
    upstream.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const url = new URL(target);
  url.hostname = '127.0.0.1';
  url.port = String(port);
  return {
    url: url.toString(),
    partition: () => {
      partitioned = true;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Polls `probe` every 50ms until it is true or `withinMs` passes; returns the elapsed ms. */
async function eventually(
  probe: () => boolean,
  withinMs: number,
): Promise<number> {
  const start = Date.now();
  while (!probe()) {
    if (Date.now() - start > withinMs)
      throw new Error(`not true within ${withinMs}ms`);
    await sleep(50);
  }
  return Date.now() - start;
}

describe('RevocationFeed (integration)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let redis: Redis;
  let stream: string;
  let map: RevocationMap;
  let feed: RevocationFeed | undefined;

  const insertLive = (
    kind: string,
    subjectId: string,
    minVersion: number | null,
  ) =>
    dataSource.query(
      `INSERT INTO revocation_events (kind, subject_id, min_version, reason, expires_at)
       VALUES ($1, $2, $3, 'test', now() + interval '10 minutes')`,
      [kind, subjectId, minVersion],
    );
  const start = async (
    client: Redis = redis,
    reader: RevocationSnapshotReader = new TypeOrmRevocationSnapshotReader(
      dataSource,
    ),
    onApplied?: (lagMs: number) => void,
  ): Promise<RevocationFeed> => {
    feed = new RevocationFeed({
      map,
      redis: client,
      reader,
      clock,
      stream,
      logger,
      ...(onApplied ? { onApplied } : {}),
    });
    await feed.start();
    return feed;
  };

  beforeAll(async () => {
    moduleRef = await createPersistenceApp();
    dataSource = moduleRef.get(DataSource);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  beforeEach(async () => {
    redis = createTestRedis();
    await redis.connect();
    stream = `revocations-test-${randomUUIDv7()}`;
    map = new RevocationMap();
    warnings.length = 0;
  });

  afterEach(async () => {
    await feed?.stop();
    feed = undefined;
    await redis.del(stream);
    redis.disconnect();
  });

  it('starts from the PG snapshot', async () => {
    const mid = randomUUIDv7();
    await insertLive('membership', mid, 2);

    await start();

    expect(map.check(claimsFor({ mid, mv: 1 }), Date.now())).toEqual({
      ok: false,
      reason: 'stale_membership',
    });
  });

  it('applies a new stream entry within 1s', async () => {
    const live = await start();
    const sid = randomUUIDv7();
    const now = Date.now();

    await redis.xadd(
      stream,
      '*',
      'kind',
      'session',
      'subjectId',
      sid,
      'minVersion',
      '',
      'expiresAtMs',
      String(now + 60_000),
      'issuedAtMs',
      String(now),
      'reason',
      'logout',
    );

    await eventually(() => !map.check(claimsFor({ sid }), Date.now()).ok, 1000);
    expect(typeof live.lastLagMs).toBe('number');
  });

  it('onApplied receives the commit→apply lag of a stream entry', async () => {
    const lags: number[] = [];
    await start(redis, new TypeOrmRevocationSnapshotReader(dataSource), (lag) =>
      lags.push(lag),
    );
    const issuedAt = Date.now() - 250;

    await redis.xadd(
      stream,
      '*',
      'kind',
      'session',
      'subjectId',
      randomUUIDv7(),
      'minVersion',
      '',
      'expiresAtMs',
      String(issuedAt + 60_000),
      'issuedAtMs',
      String(issuedAt),
      'reason',
      'logout',
    );

    await eventually(() => lags.length === 1, 1000);
    expect(lags[0]).toBeGreaterThanOrEqual(250);
  });

  it('skips a malformed entry and keeps reading', async () => {
    await start();
    const sub = randomUUIDv7();
    const now = Date.now();

    await redis.xadd(stream, '*', 'kind', 'nope');
    await redis.xadd(
      stream,
      '*',
      'kind',
      'user',
      'subjectId',
      sub,
      'minVersion',
      '5',
      'expiresAtMs',
      String(now + 60_000),
      'issuedAtMs',
      String(now),
      'reason',
      'password_change',
    );

    await eventually(
      () => !map.check(claimsFor({ sub, uv: 4 }), Date.now()).ok,
      1000,
    );
  });

  it('falls back to the PG snapshot while Redis is unreachable', async () => {
    const offline = createTestRedis('redis://127.0.0.1:1/0');
    const first = randomUUIDv7();
    const later = randomUUIDv7();
    await insertLive('user', first, 3);

    try {
      await start(offline);
      expect(map.check(claimsFor({ sub: first, uv: 2 }), Date.now()).ok).toBe(
        false,
      );

      await insertLive('user', later, 3);
      await eventually(
        () => !map.check(claimsFor({ sub: later, uv: 2 }), Date.now()).ok,
        3000,
      );
    } finally {
      await feed?.stop();
      feed = undefined;
      offline.disconnect();
    }
  });

  it('stops promptly on shutdown', async () => {
    const live = await start();
    await sleep(100); // let XREAD BLOCK start

    const begin = Date.now();
    await live.stop();
    feed = undefined;

    expect(Date.now() - begin).toBeLessThan(1500);
  });

  it('start() resolves while the snapshot source and Redis are both down, then syncs when the source returns', async () => {
    const offline = createTestRedis('redis://127.0.0.1:1/0');
    const pg = new TypeOrmRevocationSnapshotReader(dataSource);
    let sourceUp = false;
    const flaky: RevocationSnapshotReader = {
      live: async (now) => {
        if (!sourceUp) throw new Error('auth-api down');
        return pg.live(now);
      },
    };
    const sub = randomUUIDv7();

    try {
      const live = await start(offline, flaky);
      expect(live.staleForMs(Date.now())).toBe(Infinity);

      await insertLive('user', sub, 3);
      sourceUp = true;
      await eventually(
        () => !map.check(claimsFor({ sub, uv: 2 }), Date.now()).ok,
        3000,
      );
      expect(live.staleForMs(Date.now())).toBeLessThan(3000);
    } finally {
      await feed?.stop();
      feed = undefined;
      offline.disconnect();
    }
  });

  it('staleForMs stays small while Redis serves the stream', async () => {
    const live = await start();
    await sleep(1500);

    expect(live.staleForMs(Date.now())).toBeLessThan(1500);
  });

  it('names the snapshot source, not the stream, when only the snapshot fails', async () => {
    const failing: RevocationSnapshotReader = {
      live: async () => {
        throw new Error('auth-api down');
      },
    };

    await start(redis, failing);

    expect(warnings).toEqual([
      expect.stringContaining('snapshot source unreachable'),
    ]);
    expect(warnings.join('\n')).not.toContain('stream unreachable');
  });

  it('names the stream when only Redis fails', async () => {
    const offline = createTestRedis('redis://127.0.0.1:1/0');
    try {
      await start(offline);

      expect(warnings).toEqual([expect.stringContaining('stream unreachable')]);
    } finally {
      await feed?.stop();
      feed = undefined;
      offline.disconnect();
    }
  });

  it('falls back to the snapshot when Redis silently stops answering mid-read', async () => {
    const proxy = await partitionableProxy(new URL(testRedisUrl()));
    const viaProxy = createTestRedis(proxy.url);
    await viaProxy.connect();
    const sub = randomUUIDv7();

    try {
      await start(viaProxy);
      await sleep(300); // XREAD BLOCK is now in flight through the proxy
      proxy.partition();
      await insertLive('user', sub, 3);

      await eventually(
        () => !map.check(claimsFor({ sub, uv: 2 }), Date.now()).ok,
        5000,
      );
    } finally {
      await feed?.stop();
      feed = undefined;
      viaProxy.disconnect();
      await proxy.close();
    }
  }, 15_000);
});
