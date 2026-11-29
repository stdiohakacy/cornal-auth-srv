import { collectDefaultMetrics, Registry } from 'prom-client';

/** The process's Prometheus registry (Nest injection token). Default Node metrics included. */
export class MetricsRegistry extends Registry {
  constructor() {
    super();
    // event-loop delay percentiles, heap, GC, handles: SD§3.3 watches the event loop
    collectDefaultMetrics({ register: this });
  }
}
