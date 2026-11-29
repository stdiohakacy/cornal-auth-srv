import { Registry } from 'prom-client';
import { AppMetrics } from '#src/shared/infrastructure/metrics/app-metrics.js';
import type { MetricsRegistry } from '#src/shared/infrastructure/metrics/metrics-registry.js';
import type { WriteAuditBatchUseCase } from '../application/write-audit-batch.use-case.js';
import { AuditWriterLoop } from './audit-writer.loop.js';

function setup(results: (number | Error)[]) {
  const metrics = new AppMetrics(new Registry() as MetricsRegistry); // test registry
  const batch = {
    execute: async () => {
      const next = results.shift() ?? 0;
      if (next instanceof Error) throw next;
      return { fetched: next, written: next, terminated: 0 };
    },
  } as unknown as WriteAuditBatchUseCase; // only execute() is used
  return { metrics, loop: new AuditWriterLoop(batch, false, metrics) };
}
const value = async (counter: {
  get(): Promise<{ values: { value: number }[] }>;
}) => (await counter.get()).values[0]?.value ?? 0;

describe('AuditWriterLoop', () => {
  it('counts written rows and failed batches', async () => {
    const { metrics, loop } = setup([3, new Error('db down'), 2]);

    await loop.tick();
    await loop.tick();
    await loop.tick();

    expect(await value(metrics.auditRowsWritten)).toBe(5);
    expect(await value(metrics.auditBatchFailures)).toBe(1);
  });

  it('backoff doubles up to 30 s and resets after a success', async () => {
    const fail = new Error('nats down');
    const { loop } = setup([fail, fail, fail, fail, fail, fail, fail, 4, fail]);

    const waits = [];
    for (let i = 0; i < 9; i += 1) waits.push(await loop.tick());

    expect(waits).toEqual([
      1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 0, 1000,
    ]);
  });

  it('idle waits stay at 1 s', async () => {
    const { loop } = setup([0, 0, 0]);

    expect([await loop.tick(), await loop.tick(), await loop.tick()]).toEqual([
      1000, 1000, 1000,
    ]);
  });
});
