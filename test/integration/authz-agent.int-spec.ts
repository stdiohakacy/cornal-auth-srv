import { randomUUIDv7 } from 'node:crypto';
import { statSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import { exportJWK, generateKeyPair, type JWK, SignJWT } from 'jose';
import {
  type AgentConfig,
  parseAgentConfig,
} from '../../src/agent/agent-config.js';
import { type RunningAgent, startAgent } from '../../src/agent/agent.js';
import type { RevocationEntry } from '../../src/contracts/revocation.schemas.js';
import { createTestRedis, testRedisUrl } from './support/redis.js';

const ISSUER = 'https://auth.test';
const AUDIENCE = 'cornal-platform';
const INTERNAL = 'i'.repeat(32);
const OFFLINE_REDIS = 'redis://127.0.0.1:1/0';
const STALE = 'Bearer error="invalid_token", error_description="token_stale"';

type Signer = { kid: string; key: CryptoKey; jwk: JWK };
async function signer(kid: string): Promise<Signer> {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  return {
    kid,
    key: privateKey,
    jwk: { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' },
  };
}

/** Stand-in for auth-api: JWKS + revocation snapshot, switchable keys, entries and outage. */
class FakeAuthApi {
  keys: JWK[] = [];
  entries: RevocationEntry[] = [];
  down = false;
  readonly #server: Server = createServer((req, res) => {
    if (this.down) return void res.writeHead(503).end();
    if (req.url === '/.well-known/jwks.json')
      return void res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ keys: this.keys }));
    if (req.url === '/internal/revocations?snapshot=1') {
      if (req.headers['x-internal-token'] !== INTERNAL)
        return void res.writeHead(403).end();
      return void res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(
          JSON.stringify({
            generatedAt: new Date().toISOString(),
            entries: this.entries,
          }),
        );
    }
    res.writeHead(404).end();
  });

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.#server.listen(0, resolve));
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections();
    });
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function eventually<T>(
  probe: () => Promise<T>,
  accept: (value: T) => boolean,
  withinMs: number,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await probe();
    if (accept(value)) return value;
    if (Date.now() - start > withinMs)
      throw new Error(`not accepted within ${withinMs}ms`);
    await sleep(50);
  }
}

describe('authz-agent (integration)', () => {
  let api: FakeAuthApi;
  let apiUrl: string;
  let k1: Signer;
  let redis: Redis;
  let stream: string;
  let agent: RunningAgent | undefined;

  const config = (over: Record<string, string> = {}): AgentConfig => {
    const parsed = parseAgentConfig({
      AUTH_API_URL: apiUrl,
      INTERNAL_API_TOKEN: INTERNAL,
      REDIS_URL: testRedisUrl(),
      JWT_ISSUER: ISSUER,
      JWT_AUDIENCE: AUDIENCE,
      AGENT_PORT: '0',
      AGENT_ADMIN_PORT: '0',
      AGENT_METRICS_PORT: '0',
      AGENT_FEED_STALE_AFTER_MS: '1500',
      LOG_LEVEL: 'error',
      ...over,
    });
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
  };
  const start = async (over: Record<string, string> = {}) => {
    agent = await startAgent(config(over), { stream });
    return agent;
  };
  const check = async (token: string, path = '/orders') => {
    const res = await fetch(`http://127.0.0.1:${agent?.authzAddress}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: res.status, headers: res.headers };
  };
  const ready = async () =>
    (await fetch(`http://127.0.0.1:${agent?.adminPort}/readyz`)).status;
  const tokenBy = (s: Signer, sid = randomUUIDv7()) =>
    new SignJWT({ sid, uv: 0, amr: ['pwd'], auth_time: 1 })
      .setProtectedHeader({ alg: 'ES256', kid: s.kid, typ: 'at+jwt' })
      .setSubject('u1')
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(s.key);

  beforeAll(async () => {
    k1 = await signer('k1');
  });

  beforeEach(async () => {
    api = new FakeAuthApi();
    api.keys = [k1.jwk];
    apiUrl = await api.listen();
    redis = createTestRedis();
    await redis.connect();
    stream = `revocations-agent-${randomUUIDv7()}`;
  });

  afterEach(async () => {
    await agent?.stop();
    agent = undefined;
    await api.close();
    await redis.del(stream);
    redis.disconnect();
  });

  it('single process: /metrics on the metrics port counts allow and deny', async () => {
    await start();
    const scrape = async () =>
      (await fetch(`http://127.0.0.1:${agent?.metricsPort}/metrics`)).text();

    await check(await tokenBy(k1));
    await check('not-a-token');
    await check('not-a-token');

    const text = await scrape();
    expect(text).toContain('authz_decisions_total{result="allow"} 1');
    expect(text).toContain('authz_decisions_total{result="deny"} 2');
    expect(text).toContain('# TYPE authz_check_duration_seconds histogram');
    expect(text).toContain('nodejs_eventloop_lag_p99_seconds');
  });

  it('returns 200 with x-cornal headers for a valid token', async () => {
    await start();
    const sid = randomUUIDv7();

    const res = await check(await tokenBy(k1, sid));

    expect(res.status).toBe(200);
    expect(res.headers.get('x-cornal-user')).toBe('u1');
    expect(res.headers.get('x-cornal-session')).toBe(sid);
  });

  it('rejects a revoked session within 1s after XADD', async () => {
    await start();
    const sid = randomUUIDv7();
    const token = await tokenBy(k1, sid);
    const now = Date.now();

    await redis.xadd(
      stream,
      '*',
      'kind',
      'session',
      'subjectId',
      sid,
      'minVersion',
      '',
      'expiresAtMs',
      String(now + 60_000),
      'issuedAtMs',
      String(now),
      'reason',
      'logout',
    );
    const res = await eventually(
      () => check(token),
      (r) => r.status === 401,
      1000,
    );

    expect(res.headers.get('www-authenticate')).toBe(STALE);
  });

  it('falls back to the auth-api snapshot within 3s when Redis is unreachable', async () => {
    await start({ REDIS_URL: OFFLINE_REDIS });
    const sid = randomUUIDv7();
    const token = await tokenBy(k1, sid);
    expect((await check(token)).status).toBe(200);

    api.entries = [
      {
        kind: 'session',
        subjectId: sid,
        minVersion: null,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    ];

    await eventually(
      () => check(token),
      (r) => r.status === 401,
      3000,
    );
  });

  it('turns not ready and fails closed on /admin once both sources are down', async () => {
    await start({ REDIS_URL: OFFLINE_REDIS });
    const token = await tokenBy(k1);
    expect(await ready()).toBe(200);

    api.down = true;

    await eventually(ready, (status) => status === 503, 5000);
    expect((await check(token, '/admin/x')).status).toBe(503);
    expect((await check(token, '/orders')).status).toBe(200);
  });

  it('boots while dependencies are down and turns ready when they return', async () => {
    api.down = true;
    await start({ REDIS_URL: OFFLINE_REDIS });
    expect(await ready()).toBe(503);

    api.down = false;

    await eventually(ready, (status) => status === 200, 7000);
  }, 15_000);

  it('accepts a token signed with a rotated key', async () => {
    await start();
    const k2 = await signer('k2');
    api.keys = [k2.jwk, k1.jwk];

    expect((await check(await tokenBy(k2))).status).toBe(200);
  });

  it('releases what it started when a listener cannot bind', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, resolve));
    const busyPort = (blocker.address() as AddressInfo).port;
    const authzPort = await freePort();

    try {
      await expect(
        startAgent(
          config({
            AGENT_PORT: String(authzPort),
            AGENT_ADMIN_PORT: String(busyPort),
          }),
          { stream },
        ),
      ).rejects.toThrow(/EADDRINUSE/);

      const probe = createServer();
      await new Promise<void>((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(authzPort, resolve);
      });
      await new Promise((resolve) => probe.close(resolve));
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it('serves over a Unix socket that other users can connect to', async () => {
    const socketPath = join(tmpdir(), `cornal-agent-${randomUUIDv7()}.sock`);
    const viaSocket = (token: string) =>
      new Promise<number>((resolve, reject) => {
        httpRequest(
          {
            socketPath,
            path: '/orders',
            headers: { authorization: `Bearer ${token}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        )
          .on('error', reject)
          .end();
      });

    await start({ AGENT_SOCKET_PATH: socketPath });
    expect(statSync(socketPath).mode & 0o777).toBe(0o666);
    expect(await viaSocket(await tokenBy(k1))).toBe(200);

    await agent?.stop();
    agent = undefined;
    await start({ AGENT_SOCKET_PATH: socketPath }); // leftover socket is unlinked
    expect(await viaSocket(await tokenBy(k1))).toBe(200);
  });
});
