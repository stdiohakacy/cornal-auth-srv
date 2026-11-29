import { Gauge, Histogram } from 'prom-client';
import { Logger, Module } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { RevocationMap } from '#src/sdk/revocation-map.js';
import { CLOCK, type Clock } from '#src/shared/application/ports.js';
import { SECOND_MS, seconds } from '#src/shared/domain/duration.js';
import { MetricsRegistry } from '#src/shared/infrastructure/metrics/metrics-registry.js';
import { provideClass } from '#src/shared/infrastructure/di/provide-class.js';
import { REDIS } from '#src/shared/infrastructure/redis/redis.module.js';
import {
  REVOCATION_SNAPSHOT_READER,
  type RevocationSnapshotReader,
} from './application/ports.js';
import { RevocationFeed } from './infrastructure/revocation-feed.js';
import { RevocationFeedLifecycle } from './infrastructure/revocation-feed.lifecycle.js';
import { REVOCATION_STREAM } from './infrastructure/revocation-stream.js';
import { TypeOrmRevocationSnapshotReader } from './infrastructure/typeorm-revocation-snapshot.reader.js';

/** The live RevocationMap for AccessTokenGuard, kept current by RevocationFeed. */
@Module({
  providers: [
    { provide: RevocationMap, useValue: new RevocationMap() },
    provideClass(
      TypeOrmRevocationSnapshotReader,
      [DataSource],
      REVOCATION_SNAPSHOT_READER,
    ),
    {
      provide: RevocationFeed,
      inject: [
        RevocationMap,
        REDIS,
        REVOCATION_SNAPSHOT_READER,
        CLOCK,
        MetricsRegistry,
      ],
      useFactory: (
        map: RevocationMap,
        redis: Redis,
        reader: RevocationSnapshotReader,
        clock: Clock,
        registry: MetricsRegistry,
      ) => {
        const lag = new Histogram({
          name: 'auth_revocation_lag_seconds',
          help: 'Commit → applied delay of revocations in this process (SD: < 5 s)',
          buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
          registers: [registry],
        });
        const feed = new RevocationFeed({
          map,
          redis,
          reader,
          clock,
          stream: REVOCATION_STREAM,
          logger: new Logger(RevocationFeed.name),
          poll: { pruneEveryMs: seconds(10) },
          onApplied: (lagMs) => lag.observe(lagMs / SECOND_MS),
        });
        new Gauge({
          name: 'auth_revocation_feed_stale_seconds',
          help: 'How long the revocation map may have missed revocations (+Inf before the first sync)',
          registers: [registry],
          collect() {
            this.set(feed.staleForMs(clock.now().getTime()) / SECOND_MS);
          },
        });
        return feed;
      },
    },
    provideClass(RevocationFeedLifecycle, [RevocationFeed]),
  ],
  exports: [RevocationMap, REVOCATION_SNAPSHOT_READER],
})
export class RevocationFeedModule {}
