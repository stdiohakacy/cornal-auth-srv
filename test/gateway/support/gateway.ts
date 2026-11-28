import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

/** Envoy from `docker compose --profile gateway up` (deploy/envoy/envoy.yaml). */
export const ENVOY = 'http://localhost:8080';
export const AGENT_ADMIN = 'http://localhost:9901';
/** Same default as docker-compose.yml `GATEWAY_INTERNAL_TOKEN`. */
export const GATEWAY_INTERNAL_TOKEN = 'gateway-internal-token-000000000000000';
/** Envoy and the agent reach auth-srv here (host.docker.internal:3901). */
export const AUTH_SRV_PORT = 3901;
export const GATEWAY_REDIS_URL = 'redis://localhost:6380/0';

const run = promisify(execFile);

export async function compose(...args: string[]): Promise<string> {
  const { stdout } = await run('docker', [
    'compose',
    '--profile',
    'gateway',
    ...args,
  ]);
  return stdout;
}

/** Worker processes of the agent container (PID 1 is the cluster primary). */
export async function agentWorkerPids(): Promise<number[]> {
  const out = await compose('exec', '-T', 'authz-agent', 'pgrep', '-P', '1');
  return out
    .split('\n')
    .map((line) => Number.parseInt(line, 10))
    .filter((pid) => Number.isInteger(pid));
}

export async function waitUntil<T>(
  probe: () => Promise<T>,
  accept: (value: T) => boolean,
  withinMs: number,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined && accept(value)) return value;
    if (Date.now() - start > withinMs)
      throw new Error(`condition not met within ${withinMs}ms`);
    await sleep(100);
  }
}

export const agentReady = (): Promise<number> =>
  fetch(`${AGENT_ADMIN}/readyz`).then((res) => res.status);
