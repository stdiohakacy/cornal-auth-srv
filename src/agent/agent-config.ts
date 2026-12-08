import { availableParallelism } from 'node:os';
import { z } from 'zod';
import { err, ok, type Result } from '#src/shared/domain/result.js';

const port = z.coerce.number().int().min(0).max(65_535);

/** authz-agent settings; the agent reads `process.env` here and nowhere else. */
const AgentEnvSchema = z.object({
  /** Envoy talks to the agent over this Unix socket; without it the agent listens on AGENT_PORT. */
  AGENT_SOCKET_PATH: z.string().min(1).optional(),
  AGENT_PORT: port.default(9191),
  /** /livez and /readyz, kept off the authz listener (ext_authz forwards every client path). */
  AGENT_ADMIN_PORT: port.default(9901),
  /** Prometheus `/metrics` (single process, or the cluster primary aggregating its workers). */
  AGENT_METRICS_PORT: port.default(9902),
  /** auth-api base URL: JWKS and the revocation snapshot. */
  AUTH_API_URL: z.url(),
  INTERNAL_API_TOKEN: z.string().min(32),
  REDIS_URL: z.url(),
  REDIS_SENTINELS: z
    .string()
    .regex(/^\s*[\w.-]+(:\d{1,5})?(\s*,\s*[\w.-]+(:\d{1,5})?)*\s*$/)
    .optional(),
  REDIS_SENTINEL_NAME: z.string().min(1).default('mymaster'),
  /** JWKS background refresh; a published key is trusted at most this long after it appears. */
  AGENT_JWKS_REFRESH_MS: z.coerce.number().int().min(1000).default(300_000),
  JWT_ISSUER: z.url().default('http://localhost:3000'),
  JWT_AUDIENCE: z.string().min(1).default('cornal-platform'),
  /** Paths answered 503 while the revocation feed is stale; others fail open with an alert. */
  AGENT_FAIL_CLOSED_PREFIXES: z
    .string()
    .default('/admin,/finance')
    .transform((list) =>
      list
        .split(',')
        .map((prefix) => prefix.trim().replace(/\/+$/, ''))
        .filter((prefix) => prefix !== ''),
    ),
  /** Processes sharing the authz socket (node:cluster); one JS thread saturates near ~7k RPS. */
  AGENT_WORKERS: z.coerce
    .number()
    .int()
    .min(1)
    .max(64)
    .default(() => availableParallelism()),
  AGENT_FEED_STALE_AFTER_MS: z.coerce.number().int().min(1).default(30_000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export type AgentConfig = Readonly<z.infer<typeof AgentEnvSchema>>;

export function parseAgentConfig(
  env: Record<string, string | undefined>,
): Result<AgentConfig, string> {
  const parsed = AgentEnvSchema.safeParse(env);
  if (!parsed.success) return err(z.prettifyError(parsed.error));
  return ok(Object.freeze(parsed.data));
}
