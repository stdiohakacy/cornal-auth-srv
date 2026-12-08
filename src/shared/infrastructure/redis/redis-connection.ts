import { Redis } from 'ioredis';
import { seconds } from '#src/shared/domain/duration.js';

export type RedisEnv = {
  readonly REDIS_URL: string;
  /** `host[:port]` entries (port 26379 by default); set ⇒ connect through Sentinel. */
  readonly REDIS_SENTINELS?: string | undefined;
  readonly REDIS_SENTINEL_NAME?: string | undefined;
};

const SENTINEL_PORT = 26379;

export type SentinelTarget = {
  readonly sentinels: { host: string; port: number }[];
  readonly name: string;
  readonly db: number;
  readonly password?: string;
};

/** What callers choose per client (the rest comes from the environment). */
export type RedisBehaviour = {
  readonly enableOfflineQueue?: boolean;
  readonly maxRetriesPerRequest?: number | null;
  readonly lazyConnect?: boolean;
  readonly commandTimeout?: number;
};

/**
 * Where a client connects. Without Sentinel: the URL. With Sentinel: the sentinels and the
 * master name; db and password still come from REDIS_URL (its host is ignored). Framework-free:
 * shared by auth-srv and the authz-agent.
 */
export function redisOptionsFrom(
  env: RedisEnv,
): { url: string } | { options: SentinelTarget } {
  if (env.REDIS_SENTINELS === undefined || env.REDIS_SENTINELS.trim() === '')
    return { url: env.REDIS_URL };
  const url = new URL(env.REDIS_URL);
  const db = Number(url.pathname.replace('/', '') || '0');
  return {
    options: {
      sentinels: env.REDIS_SENTINELS.split(',').map((entry) => {
        const [host = '', port] = entry.trim().split(':');
        return {
          host,
          port: port === undefined ? SENTINEL_PORT : Number(port),
        };
      }),
      name: env.REDIS_SENTINEL_NAME ?? 'mymaster',
      db,
      ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    },
  };
}

/** A client from `env` with the caller's behaviour options (offline queue, retries, lazyConnect…). */
export function createRedisClient(
  env: RedisEnv,
  behaviour: RedisBehaviour,
  /** Tests only: map announced `host:port` to reachable addresses (Docker on a laptop). */
  sentinelExtras: {
    natMap?: Record<string, { host: string; port: number }>;
  } = {},
): Redis {
  const target = redisOptionsFrom(env);
  return 'url' in target
    ? new Redis(target.url, behaviour)
    : new Redis({
        ...target.options,
        ...behaviour,
        ...sentinelExtras,
        // a failover answer from the sentinels must not wait long
        sentinelMaxConnections: 3,
        sentinelCommandTimeout: seconds(1),
      });
}
