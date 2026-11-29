import cluster from 'node:cluster';
import { rmSync } from 'node:fs';
import { AggregatorRegistry } from 'prom-client';
import { pino } from 'pino';
import { startMetricsServer } from '#src/shared/infrastructure/metrics/metrics-server.js';
import { seconds } from '#src/shared/domain/duration.js';
import type { AgentConfig } from './agent-config.js';

/** Pause before replacing a dead worker, so a crash at boot cannot spin the CPU. */
const RESPAWN_DELAY_MS = seconds(1);

/**
 * Cluster primary: forks AGENT_WORKERS processes that share the authz listener (and the admin
 * port), replaces any that die, and stops them all on SIGTERM/SIGINT. Holds no agent state.
 */
export function superviseWorkers(config: AgentConfig): void {
  const logger = pino({ name: 'authz-agent', level: config.LOG_LEVEL });
  // Workers listen through the primary's handle; only the primary may remove a stale socket file.
  if (config.AGENT_SOCKET_PATH !== undefined)
    rmSync(config.AGENT_SOCKET_PATH, { force: true });

  let stopping = false;
  for (let i = 0; i < config.AGENT_WORKERS; i += 1) cluster.fork();

  // one scrape = the sum over workers (each worker's registry answers over IPC)
  const aggregator = new AggregatorRegistry();
  const metrics = startMetricsServer(
    {
      metrics: () => aggregator.clusterMetrics(),
      contentType: aggregator.contentType,
    },
    config.AGENT_METRICS_PORT === 0 ? 'ephemeral' : config.AGENT_METRICS_PORT,
  );

  cluster.on('exit', (worker, code, signal) => {
    if (stopping) {
      if (Object.keys(cluster.workers ?? {}).length === 0) process.exit(0);
      return;
    }
    logger.warn(
      { pid: worker.process.pid, code, signal },
      'authz-agent worker died, replacing it',
    );
    setTimeout(() => cluster.fork(), RESPAWN_DELAY_MS);
  });

  const shutdown = (): void => {
    stopping = true;
    void metrics.then((server) => server?.close());
    for (const worker of Object.values(cluster.workers ?? {}))
      worker?.process.kill('SIGTERM');
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  logger.info({ workers: config.AGENT_WORKERS }, 'authz-agent primary started');
}
