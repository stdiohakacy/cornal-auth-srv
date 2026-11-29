import { Registry } from 'prom-client';
import { createAgentMetrics, decisionResult } from './agent-metrics.js';

describe('agent metrics', () => {
  it('maps each decision outcome to its result label', () => {
    expect(decisionResult(200, false)).toBe('allow');
    expect(decisionResult(200, true)).toBe('stale_open');
    expect(decisionResult(401, false)).toBe('deny');
    expect(decisionResult(503, false)).toBe('stale_closed');
    expect(decisionResult('error', false)).toBe('error');
  });

  it('feed stale gauge reports +Inf before the first sync; jwks gauge is 0/1', async () => {
    const registry = new Registry();
    let loaded = false;
    createAgentMetrics(registry, {
      feedStaleForMs: () => Infinity,
      jwksLoaded: () => loaded,
    });

    let text = await registry.metrics();
    expect(text).toContain('authz_feed_stale_seconds +Inf');
    expect(text).toContain('authz_jwks_loaded 0');
    loaded = true;
    text = await registry.metrics();
    expect(text).toContain('authz_jwks_loaded 1');
  });
});
