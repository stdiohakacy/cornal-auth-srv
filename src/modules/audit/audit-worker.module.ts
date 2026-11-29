import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { APP_CONFIG, type AppConfig } from '#src/config/env.schema.js';
import { ReadinessRegistry } from '#src/health/readiness.registry.js';
import { CLOCK } from '#src/shared/application/ports.js';
import { provideClass } from '#src/shared/infrastructure/di/provide-class.js';
import { AppMetrics } from '#src/shared/infrastructure/metrics/app-metrics.js';
import { NatsClient } from '#src/shared/infrastructure/nats/nats-client.js';
import { AUDIT_FEED, AUDIT_LOG_WRITER } from './application/ports.js';
import { WriteAuditBatchUseCase } from './application/write-audit-batch.use-case.js';
import { AuditPartitionJob } from './infrastructure/audit-partition.job.js';
import { AuditWriterLoop } from './infrastructure/audit-writer.loop.js';
import { JetStreamAuditFeed } from './infrastructure/jetstream-audit-feed.js';
import { PgAuditLogWriter } from './infrastructure/pg-audit-log-writer.js';

/** `worker` role: audit stream (NATS JetStream) → batched inserts into audit_logs; partition upkeep. */
@Module({
  providers: [
    provideClass(JetStreamAuditFeed, [NatsClient], AUDIT_FEED),
    provideClass(PgAuditLogWriter, [DataSource], AUDIT_LOG_WRITER),
    provideClass(AuditPartitionJob, [DataSource, CLOCK]),
    provideClass(WriteAuditBatchUseCase, [AUDIT_FEED, AUDIT_LOG_WRITER]),
    {
      provide: AuditWriterLoop,
      inject: [WriteAuditBatchUseCase, APP_CONFIG, AppMetrics],
      useFactory: (
        batch: WriteAuditBatchUseCase,
        config: AppConfig,
        metrics: AppMetrics,
      ) => new AuditWriterLoop(batch, config.AUDIT_WRITER_ENABLED, metrics),
    },
  ],
  exports: [WriteAuditBatchUseCase],
})
export class AuditWorkerModule implements OnModuleInit {
  constructor(
    private readonly readiness: ReadinessRegistry,
    @Inject(NatsClient) private readonly nats: NatsClient,
  ) {}

  onModuleInit(): void {
    this.readiness.register('nats', async () => {
      const connection = await this.nats.connection();
      return !connection.isClosed();
    });
  }
}
