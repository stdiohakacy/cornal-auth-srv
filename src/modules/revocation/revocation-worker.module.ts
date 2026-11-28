import { Module } from '@nestjs/common';
import {
  fixed,
  provideClass,
} from '#src/shared/infrastructure/di/provide-class.js';
import { REDIS } from '#src/shared/infrastructure/redis/redis.module.js';
import {
  REVOCATION_STREAM,
  RevocationFanoutConsumer,
} from './infrastructure/revocation-fanout.consumer.js';
import { RevocationCoreModule } from './revocation-core.module.js';

/** `worker` role: fans committed revocations out to Redis. */
@Module({
  imports: [RevocationCoreModule],
  providers: [
    provideClass(RevocationFanoutConsumer, [REDIS, fixed(REVOCATION_STREAM)]),
  ],
})
export class RevocationWorkerModule {}
