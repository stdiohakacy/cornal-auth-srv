import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { MetricsRegistry } from './metrics-registry.js';
import { registerOutboxGauges } from './outbox-metrics.js';

/** `worker` role only: outbox backlog / dead-letter gauges (two counts per scrape). */
@Module({})
export class OutboxMetricsModule implements OnModuleInit {
  constructor(
    @Inject(MetricsRegistry) private readonly registry: MetricsRegistry,
    @Inject(DataSource) private readonly dataSource: DataSource,
  ) {}

  onModuleInit(): void {
    registerOutboxGauges(this.registry, this.dataSource);
  }
}
