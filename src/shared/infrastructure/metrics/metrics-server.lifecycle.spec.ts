import { Registry } from 'prom-client';
import { MetricsServerLifecycle } from './metrics-server.lifecycle.js';
import { startMetricsServer } from './metrics-server.js';

describe('MetricsServerLifecycle', () => {
  it('the metrics listener closes with the app', async () => {
    const server = await startMetricsServer(new Registry(), 'ephemeral');
    if (!server) throw new Error('no server');
    const lifecycle = new MetricsServerLifecycle();
    lifecycle.attach(server);

    await lifecycle.onApplicationShutdown();

    expect(server.listening).toBe(false);
  });

  it('nothing attached (METRICS_PORT=0) is fine', async () => {
    await expect(
      new MetricsServerLifecycle().onApplicationShutdown(),
    ).resolves.toBeUndefined();
  });
});
