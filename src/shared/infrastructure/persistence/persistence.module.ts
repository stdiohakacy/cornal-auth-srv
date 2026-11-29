import { Global, Inject, Module, type OnModuleInit } from '@nestjs/common';
import { Outbox, OutboxModule, OutboxStorage } from '@nestjs/outbox';
import { fromTypeOrm, PostgresOutboxStore } from '@nestjs/outbox/postgres';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { APP_CONFIG, type AppConfig } from '#src/config/env.schema.js';
import { ReadinessRegistry } from '#src/health/readiness.registry.js';
import {
  AUDIT_RECORDER,
  type AuditRecorder,
  UNIT_OF_WORK,
} from '#src/shared/application/ports.js';
import { OUTBOX_RETRY, OutboxDeadLetterAlerts } from './outbox-policy.js';
import { routeOf } from '../audit/audit-message.js';
import { AppMetrics } from '../metrics/app-metrics.js';
import { OutboxAuditRecorder } from '../audit/outbox-audit-recorder.js';
import { systemClock } from '../clock.module.js';
import { RequestContext } from '../request-context/request-context.js';
import { JetStreamTransport } from '../nats/jetstream.transport.js';
import { NatsClient } from '../nats/nats-client.js';
import { NatsModule } from '../nats/nats.module.js';
import { AuditedEvents } from './audited-events.js';
import { OutboxTopics } from './outbox-topics.js';
import {
  READ_DATA_SOURCE,
  readDataSourceProviders,
} from './read-data-source.js';
import { TransactionContext } from './transaction-context.js';
import { TypeOrmUnitOfWork } from './typeorm-unit-of-work.js';

/**
 * PostgreSQL through PgBouncer (DATABASE_URL), the Unit of Work, the transactional outbox stored in
 * the same database, and the `postgres` readiness probe. Migrations are NOT run here: `pnpm db:migrate`.
 */
@Global()
@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => ({
        type: 'postgres',
        url: config.DATABASE_URL,
        autoLoadEntities: true,
        synchronize: false,
        migrationsRun: false,
        retryAttempts: 3,
        extra: {
          max: config.DB_POOL_MAX,
          connectionTimeoutMillis: config.DB_CONNECT_TIMEOUT_MS,
        },
      }),
    }),
    NatsModule,
    OutboxModule.forRootAsync({
      inject: [APP_CONFIG, NatsClient],
      useFactory: (config: AppConfig, nats: NatsClient) => ({
        relay: { enabled: config.OUTBOX_RELAY_ENABLED, pollInterval: '250ms' },
        retry: OUTBOX_RETRY,
        // audit.* → NATS JetStream (audit writer); everything else → @OnOutboxMessage handlers
        transports: { nats: new JetStreamTransport(nats) },
        route: routeOf,
      }),
    }),
  ],
  providers: [
    { provide: TransactionContext, useValue: new TransactionContext() },
    { provide: OutboxTopics, useValue: new OutboxTopics() },
    { provide: AuditedEvents, useValue: new AuditedEvents() },
    {
      provide: AUDIT_RECORDER,
      inject: [DataSource, Outbox, RequestContext, AppMetrics],
      useFactory: (
        dataSource: DataSource,
        outbox: Outbox<EntityManager>,
        request: RequestContext,
        metrics: AppMetrics,
      ): AuditRecorder =>
        new OutboxAuditRecorder(
          dataSource,
          outbox,
          request,
          systemClock,
          metrics,
        ),
    },
    { provide: UNIT_OF_WORK, useClass: TypeOrmUnitOfWork },
    OutboxDeadLetterAlerts,
    ...readDataSourceProviders,
    {
      provide: PostgresOutboxStore,
      inject: [DataSource, OutboxStorage],
      useFactory: (dataSource: DataSource, storage: OutboxStorage) =>
        new PostgresOutboxStore(
          { executor: fromTypeOrm(dataSource), migrate: false },
          storage,
        ),
    },
  ],
  exports: [
    TransactionContext,
    UNIT_OF_WORK,
    OutboxTopics,
    AuditedEvents,
    AUDIT_RECORDER,
    READ_DATA_SOURCE,
  ],
})
export class PersistenceModule implements OnModuleInit {
  constructor(
    @Inject(DataSource) private readonly dataSource: DataSource,
    private readonly readiness: ReadinessRegistry,
  ) {}

  onModuleInit(): void {
    this.readiness.register('postgres', async () => {
      await this.dataSource.query('SELECT 1');
      return true;
    });
  }
}
