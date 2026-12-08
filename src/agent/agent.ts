import { chmodSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { JSONWebKeySet } from 'jose';
import { pino } from 'pino';
import { RevocationFeed } from '#src/modules/revocation/infrastructure/revocation-feed.js';
import { REVOCATION_STREAM } from '#src/modules/revocation/infrastructure/revocation-stream.js';
import { RevocationMap } from '#src/sdk/revocation-map.js';
import { createRedisClient } from '#src/shared/infrastructure/redis/redis-connection.js';
import { seconds } from '#src/shared/domain/duration.js';
import type { AgentConfig } from './agent-config.js';
import { authorize } from './authorize.js';
import { AggregatorRegistry, Registry } from 'prom-client';
import { startMetricsServer } from '#src/shared/infrastructure/metrics/metrics-server.js';
import { createAgentMetrics, decisionResult } from './agent-metrics.js';
import { HttpRevocationSnapshotReader } from './http-snapshot-reader.js';
import { JwksCache } from './jwks-cache.js';

export const AGENT_PRUNE_EVERY_MS = seconds(5);
const FAIL_OPEN_ALERT_EVERY_MS = seconds(10);

export type RunningAgent = {
  /** Socket path, or the TCP port actually bound. */
  readonly authzAddress: string | number;
  readonly adminPort: number;
  /** Undefined in cluster workers: the primary serves the aggregated metrics. */
  readonly metricsPort: number | undefined;
  stop(): Promise<void>;
};

const listen = (server: Server, target: string | number): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(target, () => {
      server.off('error', reject);
      resolve();
    });
  });

const portOf = (server: Server): number =>
  (server.address() as AddressInfo).port;

const close = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

/**
 * The authz-agent (SD §1.2): Envoy ext_authz HTTP checks answered from memory (JWKS cache +
 * RevocationMap). No Nest, no DB; auth-api and Redis outages degrade it but never stop it.
 */
export async function startAgent(
  config: AgentConfig,
  overrides: {
    readonly nowMs?: () => number;
    readonly stream?: string;
    /** false in cluster workers: the primary owns the socket file and removed any leftover. */
    readonly unlinkSocket?: boolean;
    /** Cluster worker: metrics go to the primary over IPC instead of a listener here. */
    readonly clusterWorker?: boolean;
  } = {},
): Promise<RunningAgent> {
  const nowMs = overrides.nowMs ?? Date.now;
  const logger = pino({ name: 'authz-agent', level: config.LOG_LEVEL });
  const feedLogger = {
    log: (message: string) => logger.info(message),
    warn: (message: string) => logger.warn(message),
    debug: (message: string) => logger.debug(message),
  };
  const redis = createRedisClient(config, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
  });
  redis.on('error', () => undefined); // surfaced by the feed, once per outage
  await redis.connect().catch(() => undefined);

  const registry = new Registry();
  // in a cluster worker, the primary's AggregatorRegistry collects this registry over IPC;
  // prom-client attaches the worker's IPC listener only when an AggregatorRegistry is created
  if (overrides.clusterWorker === true) {
    new AggregatorRegistry();
    AggregatorRegistry.setRegistries([registry]);
  }
  let feedRef: RevocationFeed | undefined;
  let jwksRef: JwksCache | undefined;
  const metrics = createAgentMetrics(registry, {
    feedStaleForMs: () => feedRef?.staleForMs(nowMs()) ?? Infinity,
    jwksLoaded: () => jwksRef?.loaded ?? false,
  });

  const map = new RevocationMap();
  const feed = new RevocationFeed({
    map,
    redis,
    reader: new HttpRevocationSnapshotReader(
      config.AUTH_API_URL,
      config.INTERNAL_API_TOKEN,
    ),
    clock: { now: () => new Date(nowMs()) },
    stream: overrides.stream ?? REVOCATION_STREAM,
    logger: feedLogger,
    poll: { pruneEveryMs: AGENT_PRUNE_EVERY_MS },
    onApplied: (lagMs) => metrics.revocationLag.observe(lagMs / 1000),
  });
  feedRef = feed;
  const jwks = new JwksCache(
    async (): Promise<JSONWebKeySet> => {
      const response = await fetch(
        new URL('/.well-known/jwks.json', config.AUTH_API_URL),
        { signal: AbortSignal.timeout(seconds(1)) },
      );
      if (!response.ok) throw new Error(`JWKS: HTTP ${response.status}`);
      // auth-api is trusted; jose validates each key when it is used
      return (await response.json()) as JSONWebKeySet;
    },
    nowMs,
    feedLogger,
    { everyMs: config.AGENT_JWKS_REFRESH_MS },
  );
  jwksRef = jwks;
  await Promise.all([jwks.start(), feed.start()]);

  let lastAlertMs = Number.NEGATIVE_INFINITY;
  const onFailOpen = (path: string): void => {
    const now = nowMs();
    if (now - lastAlertMs < FAIL_OPEN_ALERT_EVERY_MS) return;
    lastAlertMs = now;
    logger.warn({ path }, 'revocation feed stale, failing open');
  };

  const authz = createServer((req, res) => {
    const stopTimer = metrics.checkDuration.startTimer();
    let failedOpen = false;
    authorize(
      { authorization: req.headers.authorization, path: req.url ?? '/' },
      {
        keys: jwks.getKey,
        issuer: config.JWT_ISSUER,
        audience: config.JWT_AUDIENCE,
        map,
        feedStaleForMs: (now) => feed.staleForMs(now),
        staleAfterMs: config.AGENT_FEED_STALE_AFTER_MS,
        failClosedPrefixes: config.AGENT_FAIL_CLOSED_PREFIXES,
        nowMs,
        onFailOpen: (path) => {
          failedOpen = true;
          onFailOpen(path);
        },
      },
    ).then(
      (decision) => {
        stopTimer();
        metrics.decisions.inc({
          result: decisionResult(decision.status, failedOpen),
        });
        res.writeHead(decision.status, decision.headers).end();
      },
      (error: unknown) => {
        stopTimer();
        metrics.decisions.inc({ result: 'error' });
        logger.error({ err: error }, 'authz check failed');
        res.writeHead(500).end();
      },
    );
  });
  const admin = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/livez')
      return void res.writeHead(200).end('ok');
    if (req.method === 'GET' && req.url === '/readyz') {
      const ready =
        jwks.loaded &&
        feed.staleForMs(nowMs()) <= config.AGENT_FEED_STALE_AFTER_MS;
      return void res
        .writeHead(ready ? 200 : 503)
        .end(ready ? 'ready' : 'not ready');
    }
    res.writeHead(404).end();
  });

  let metricsServer: Server | undefined;
  const stop = async (): Promise<void> => {
    await Promise.all([
      close(authz),
      close(admin),
      ...(metricsServer ? [close(metricsServer)] : []),
    ]);
    jwks.stop();
    await feed.stop();
    redis.disconnect();
  };

  const socketPath = config.AGENT_SOCKET_PATH;
  try {
    if (socketPath !== undefined && overrides.unlinkSocket !== false)
      rmSync(socketPath, { force: true }); // leftover from a crash
    await listen(authz, socketPath ?? config.AGENT_PORT);
    // Envoy runs as another uid; the volume shared only with Envoy is the access boundary.
    if (socketPath !== undefined) chmodSync(socketPath, 0o666);
    await listen(admin, config.AGENT_ADMIN_PORT);
    if (overrides.clusterWorker !== true)
      metricsServer = await startMetricsServer(
        registry,
        config.AGENT_METRICS_PORT === 0
          ? 'ephemeral'
          : config.AGENT_METRICS_PORT,
      );
  } catch (error) {
    await stop(); // release the feed, Redis and any listener already bound
    throw error;
  }
  const authzAddress = socketPath ?? portOf(authz);
  logger.info(
    { authz: authzAddress, admin: portOf(admin) },
    'authz-agent listening',
  );

  return {
    authzAddress,
    adminPort: portOf(admin),
    metricsPort: metricsServer ? portOf(metricsServer) : undefined,
    stop,
  };
}
