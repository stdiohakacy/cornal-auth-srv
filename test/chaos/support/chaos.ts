import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { compose } from '../../gateway/support/gateway.js';

/** Compose services the drills stop; each one has a healthcheck to wait for. */
export type Service = 'postgres' | 'redis' | 'nats';

export async function startService(name: Service): Promise<void> {
  await compose('start', name);
  for (let i = 0; i < 150; i += 1) {
    const status = await compose('ps', '--format', '{{.Health}}', name);
    if (status.trim() === 'healthy') return;
    await sleep(200);
  }
  throw new Error(`${name} did not become healthy`);
}

/** Stops `name` for the duration of `fn`, and always starts it again. */
export async function withServiceStopped<T>(
  name: Service,
  fn: () => Promise<T>,
): Promise<T> {
  await compose('stop', name);
  try {
    return await fn();
  } finally {
    await startService(name);
  }
}

/** Milliseconds until `probe()` satisfies `accept` (throws after `withinMs`). */
export async function timeUntil<T>(
  probe: () => Promise<T>,
  accept: (value: T) => boolean,
  withinMs: number,
): Promise<number> {
  const start = Date.now();
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined && accept(value)) return Date.now() - start;
    if (Date.now() - start > withinMs)
      throw new Error(`condition not met within ${withinMs}ms`);
    await sleep(100);
  }
}

const RESULTS = 'bench/results/chaos.json';

/** Drill measurements for docs/ops/nfr-report.md (merged per drill name). */
export function record(drill: string, values: Record<string, number>): void {
  mkdirSync('bench/results', { recursive: true });
  let all: Record<string, unknown> = {};
  try {
    all = JSON.parse(readFileSync(RESULTS, 'utf8')) as Record<string, unknown>; // our own file
  } catch {
    all = {};
  }
  all[drill] = { ...values, at: new Date().toISOString() };
  writeFileSync(RESULTS, JSON.stringify(all, null, 2));
}
