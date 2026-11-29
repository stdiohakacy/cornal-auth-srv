import type { AddressInfo } from 'node:net';
import { Counter, Registry } from 'prom-client';
import { startMetricsServer } from './metrics-server.js';

describe('startMetricsServer', () => {
  it('port 0 starts nothing', async () => {
    expect(await startMetricsServer(new Registry(), 0)).toBeUndefined();
  });

  it('serves GET /metrics in the Prometheus text format; other paths 404', async () => {
    const registry = new Registry();
    new Counter({
      name: 'test_hits_total',
      help: 'test',
      registers: [registry],
    }).inc(3);
    const server = await startMetricsServer(registry, 'ephemeral');
    if (!server) throw new Error('no server');
    const { port } = server.address() as AddressInfo; // TCP listener
    try {
      const ok = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-type')).toContain('text/plain');
      expect(await ok.text()).toContain('test_hits_total 3');
      expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects when the port is already taken (never hangs the boot)', async () => {
    const first = await startMetricsServer(new Registry(), 'ephemeral');
    if (!first) throw new Error('no server');
    const { port } = first.address() as AddressInfo; // TCP listener
    try {
      await expect(startMetricsServer(new Registry(), port)).rejects.toThrow(
        /EADDRINUSE/,
      );
    } finally {
      await new Promise((resolve) => first.close(resolve));
    }
  });
});
