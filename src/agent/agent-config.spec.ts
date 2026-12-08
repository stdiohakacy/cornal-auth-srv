import { availableParallelism } from 'node:os';
import { parseAgentConfig } from './agent-config.js';

const minimal = {
  AUTH_API_URL: 'http://auth-api:3000',
  REDIS_URL: 'redis://redis:6379',
  INTERNAL_API_TOKEN: 'x'.repeat(32),
};

describe('parseAgentConfig', () => {
  it('parses defaults and the prefix list', () => {
    const parsed = parseAgentConfig({
      ...minimal,
      AGENT_FAIL_CLOSED_PREFIXES: '/admin, /finance/',
    });

    expect(parsed).toEqual({
      ok: true,
      value: expect.objectContaining({
        AGENT_PORT: 9191,
        AGENT_ADMIN_PORT: 9901,
        JWT_ISSUER: 'http://localhost:3000',
        JWT_AUDIENCE: 'cornal-platform',
        AGENT_FAIL_CLOSED_PREFIXES: ['/admin', '/finance'],
        AGENT_FEED_STALE_AFTER_MS: 30_000,
        LOG_LEVEL: 'info',
      }),
    });
    expect(parseAgentConfig(minimal)).toMatchObject({
      ok: true,
      value: { AGENT_FAIL_CLOSED_PREFIXES: ['/admin', '/finance'] },
    });
  });

  it('rejects a short INTERNAL_API_TOKEN', () => {
    expect(
      parseAgentConfig({ ...minimal, INTERNAL_API_TOKEN: 'x'.repeat(31) }).ok,
    ).toBe(false);
  });

  it('requires AUTH_API_URL and REDIS_URL', () => {
    const { AUTH_API_URL: _a, ...noApi } = minimal;
    const { REDIS_URL: _r, ...noRedis } = minimal;

    expect(parseAgentConfig(noApi).ok).toBe(false);
    expect(parseAgentConfig(noRedis).ok).toBe(false);
  });

  it('AGENT_WORKERS defaults to the available CPUs and rejects 0', () => {
    expect(parseAgentConfig(minimal)).toMatchObject({
      ok: true,
      value: { AGENT_WORKERS: availableParallelism() },
    });
    expect(parseAgentConfig({ ...minimal, AGENT_WORKERS: '2' })).toMatchObject({
      ok: true,
      value: { AGENT_WORKERS: 2 },
    });
    expect(parseAgentConfig({ ...minimal, AGENT_WORKERS: '0' }).ok).toBe(false);
  });

  it('AGENT_JWKS_REFRESH_MS defaults to 5 min and refuses < 1 s', () => {
    const base = {
      AUTH_API_URL: 'http://auth-api:3000',
      INTERNAL_API_TOKEN: 'i'.repeat(32),
      REDIS_URL: 'redis://localhost:6379',
    };
    const parsed = parseAgentConfig(base);
    expect(parsed.ok && parsed.value.AGENT_JWKS_REFRESH_MS).toBe(300_000);
    expect(parseAgentConfig({ ...base, AGENT_JWKS_REFRESH_MS: '500' }).ok).toBe(
      false,
    );
  });
});
