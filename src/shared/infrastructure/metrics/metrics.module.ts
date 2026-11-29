import { Global, Module } from '@nestjs/common';
import { AppMetrics } from './app-metrics.js';
import { MetricsRegistry } from './metrics-registry.js';

/** One registry per process; global so any module can register a gauge on it. */
@Global()
@Module({
  providers: [
    { provide: MetricsRegistry, useFactory: () => new MetricsRegistry() },
    {
      provide: AppMetrics,
      inject: [MetricsRegistry],
      useFactory: (registry: MetricsRegistry) => new AppMetrics(registry),
    },
  ],
  exports: [MetricsRegistry, AppMetrics],
})
export class MetricsModule {}
