import { Logger, Module } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { RevocationMap } from '#src/sdk/revocation-map.js';
import { CLOCK, type Clock } from '#src/shared/application/ports.js';
import { seconds } from '#src/shared/domain/duration.js';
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
      inject: [RevocationMap, REDIS, REVOCATION_SNAPSHOT_READER, CLOCK],
      useFactory: (
        map: RevocationMap,
        redis: Redis,
        reader: RevocationSnapshotReader,
        clock: Clock,
      ) =>
        new RevocationFeed({
          map,
          redis,
          reader,
          clock,
          stream: REVOCATION_STREAM,
          logger: new Logger(RevocationFeed.name),
          poll: { pruneEveryMs: seconds(10) },
        }),
    },
    provideClass(RevocationFeedLifecycle, [RevocationFeed]),
  ],
  exports: [RevocationMap, REVOCATION_SNAPSHOT_READER],
})
export class RevocationFeedModule {}
