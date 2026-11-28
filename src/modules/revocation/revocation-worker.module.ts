import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  fixed,
  provideClass,
} from '#src/shared/infrastructure/di/provide-class.js';
import { REDIS } from '#src/shared/infrastructure/redis/redis.module.js';
import { RevocationFanoutConsumer } from './infrastructure/revocation-fanout.consumer.js';
import { REVOCATION_STREAM } from './infrastructure/revocation-stream.js';
import { RevocationCleanupJob } from './infrastructure/revocation-cleanup.job.js';
import { RevocationCoreModule } from './revocation-core.module.js';

/** `worker` role: fans committed revocations out to Redis; deletes expired ones. */
@Module({
  imports: [RevocationCoreModule],
  providers: [
    provideClass(RevocationFanoutConsumer, [REDIS, fixed(REVOCATION_STREAM)]),
    provideClass(RevocationCleanupJob, [DataSource]),
  ],
})
export class RevocationWorkerModule {}
