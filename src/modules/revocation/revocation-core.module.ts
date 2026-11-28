import { Module, type OnModuleInit } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '#src/config/env.schema.js';
import { CLOCK, REVOCATION_ISSUER } from '#src/shared/application/ports.js';
import { seconds } from '#src/shared/domain/duration.js';
import {
  from,
  provideClass,
} from '#src/shared/infrastructure/di/provide-class.js';
import { OutboxTopics } from '#src/shared/infrastructure/persistence/outbox-topics.js';
import { TransactionContext } from '#src/shared/infrastructure/persistence/transaction-context.js';
import { REVOCATION_ISSUED } from './domain/revocation-issued.js';
import { TypeOrmRevocationIssuer } from './infrastructure/typeorm-revocation-issuer.js';

/** REVOCATION_ISSUER for every module whose use cases change authorization. */
@Module({
  providers: [
    provideClass(
      TypeOrmRevocationIssuer,
      [
        TransactionContext,
        CLOCK,
        from<AppConfig>(APP_CONFIG, (c) => seconds(c.ACCESS_TOKEN_TTL_SECONDS)),
      ],
      REVOCATION_ISSUER,
    ),
  ],
  exports: [REVOCATION_ISSUER],
})
export class RevocationCoreModule implements OnModuleInit {
  constructor(private readonly topics: OutboxTopics) {}

  /** Consumed by RevocationWorkerModule (fan-out to Redis). */
  onModuleInit(): void {
    this.topics.register(REVOCATION_ISSUED);
  }
}
