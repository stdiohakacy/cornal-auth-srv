import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { RevocationMap } from '#src/sdk/revocation-map.js';
import { CLOCK } from '#src/shared/application/ports.js';
import {
  fixed,
  provideClass,
} from '#src/shared/infrastructure/di/provide-class.js';
import { REDIS } from '#src/shared/infrastructure/redis/redis.module.js';
import { REVOCATION_SNAPSHOT_READER } from './application/ports.js';
import { REVOCATION_STREAM } from './infrastructure/revocation-fanout.consumer.js';
import { RevocationFeed } from './infrastructure/revocation-feed.js';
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
    provideClass(RevocationFeed, [
      RevocationMap,
      REDIS,
      REVOCATION_SNAPSHOT_READER,
      CLOCK,
      fixed(REVOCATION_STREAM),
    ]),
  ],
  exports: [RevocationMap, REVOCATION_SNAPSHOT_READER],
})
export class RevocationFeedModule {}
