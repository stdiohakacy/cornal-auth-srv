import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  type Registry,
} from 'prom-client';
import { SECOND_MS } from '#src/shared/domain/duration.js';

export type DecisionResult =
  'allow' | 'deny' | 'stale_open' | 'stale_closed' | 'error';

/** 200 → allow (stale_open when the stale-feed policy let it through), 401 → deny, 503 → stale_closed. */
export function decisionResult(
  status: 200 | 401 | 503 | 'error',
  failedOpen: boolean,
): DecisionResult {
  if (status === 'error') return 'error';
  if (status === 401) return 'deny';
  if (status === 503) return 'stale_closed';
  return failedOpen ? 'stale_open' : 'allow';
}

export type AgentMetrics = {
  readonly decisions: Counter<'result'>;
  readonly checkDuration: Histogram;
  readonly revocationLag: Histogram;
};

/** The agent's metrics (docs/ops/metrics.md), plus default Node metrics, on `registry`. */
export function createAgentMetrics(
  registry: Registry,
  sources: { feedStaleForMs(): number; jwksLoaded(): boolean },
): AgentMetrics {
  const registers = [registry];
  collectDefaultMetrics({ register: registry });
  new Gauge({
    name: 'authz_feed_stale_seconds',
    help: 'How long the revocation map may have missed revocations (+Inf before the first sync)',
    registers,
    // the cluster primary keeps the worst worker
    aggregator: 'max',
    collect() {
      this.set(sources.feedStaleForMs() / SECOND_MS);
    },
  });
  new Gauge({
    name: 'authz_jwks_loaded',
    help: '1 once the JWKS cache holds keys',
    registers,
    aggregator: 'min',
    collect() {
      this.set(sources.jwksLoaded() ? 1 : 0);
    },
  });
  return {
    decisions: new Counter({
      name: 'authz_decisions_total',
      help: 'ext_authz decisions by result',
      labelNames: ['result'],
      registers,
    }),
    checkDuration: new Histogram({
      name: 'authz_check_duration_seconds',
      help: 'Time to answer one ext_authz check (Envoy times out at 50 ms)',
      buckets: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1],
      registers,
    }),
    revocationLag: new Histogram({
      name: 'authz_revocation_lag_seconds',
      help: 'Commit → applied delay of revocations in this agent (SD: < 5 s)',
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
      registers,
    }),
  };
}
