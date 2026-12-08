import { Global, Module } from '@nestjs/common';
import { AppMetrics } from './app-metrics.js';
import { MetricsRegistry } from './metrics-registry.js';
import { MetricsServerLifecycle } from './metrics-server.lifecycle.js';

/** One registry per process; global so any module can register a gauge on it. */
@Global()
@Module({
  providers: [
    { provide: MetricsRegistry, useFactory: () => new MetricsRegistry() },
    { provide: MetricsServerLifecycle, useValue: new MetricsServerLifecycle() },
    {
      provide: AppMetrics,
      inject: [MetricsRegistry],
      useFactory: (registry: MetricsRegistry) => new AppMetrics(registry),
    },
  ],
  exports: [MetricsRegistry, AppMetrics, MetricsServerLifecycle],
})
export class MetricsModule {}
