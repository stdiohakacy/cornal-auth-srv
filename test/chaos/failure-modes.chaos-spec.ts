import { generateKeyPairSync, randomUUIDv7 } from 'node:crypto';
import { OutboxRelay } from '@nestjs/outbox';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { WriteAuditBatchUseCase } from '../../src/modules/audit/application/write-audit-batch.use-case.js';
import { AuditWorkerModule } from '../../src/modules/audit/audit-worker.module.js';
import {
  EMAIL_SENDER,
  type EmailMessage,
} from '../../src/modules/identity/application/ports.js';
import { IdentityHttpModule } from '../../src/modules/identity/identity-http.module.js';
import { IdentityWorkerModule } from '../../src/modules/identity/identity-worker.module.js';
import { RevocationWorkerModule } from '../../src/modules/revocation/revocation-worker.module.js';
import { SessionHttpModule } from '../../src/modules/session/session-http.module.js';
import { createTestApp } from '../e2e/support/create-app.js';
import {
  agentReady,
  AUTH_SRV_PORT,
  compose,
  ENVOY,
  GATEWAY_INTERNAL_TOKEN,
  waitUntil,
} from '../gateway/support/gateway.js';
import {
  record,
  startService,
  timeUntil,
  withServiceStopped,
} from './support/chaos.js';

const PASSWORD = 'correct-horse-battery';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.94.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
// one key across app restarts, as in production (the agent keeps its JWKS cache)
const SIGNING_KEYS = [
  {
    kid: `chaos-${Date.now()}`,
    pem: generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ format: 'pem', type: 'pkcs8' })
      .toString(),
  },
];

/**
 * SD§1.3 failure modes, against the real compose services and the gateway stack
 * (`docker compose --profile gateway up -d --build --wait`). Run alone: `pnpm test:chaos`.
 */
describe('failure modes (chaos)', () => {
  let app: NestExpressApplication;
  const sent: EmailMessage[] = [];

  const apiApp = async (withWorker: boolean) => {
    const created = await createTestApp(
      {
        APP_ROLE: 'api',
        INTERNAL_API_TOKEN: GATEWAY_INTERNAL_TOKEN,
        JWT_SIGNING_KEYS: SIGNING_KEYS,
      },
      {
        imports: [
          IdentityHttpModule,
          SessionHttpModule,
          ...(withWorker
            ? [IdentityWorkerModule, RevocationWorkerModule, AuditWorkerModule]
            : []),
        ],
        providers: [
          {
            token: EMAIL_SENDER,
            value: { send: async (m: EmailMessage) => void sent.push(m) },
          },
        ],
      },
    );
    await created.listen(AUTH_SRV_PORT, '0.0.0.0');
    return created;
  };
  const direct = () => request(app.getHttpServer());
  const relay = (on = app) => on.get(OutboxRelay).runOnce();
  const viaEnvoy = (path: string, token: string) =>
    fetch(`${ENVOY}${path}`, { headers: { authorization: `Bearer ${token}` } });
  const loginStatus = (email: string) =>
    fetch(`http://localhost:${AUTH_SRV_PORT}/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-client-type': 'mobile',
        'x-forwarded-for': nextIp(),
      },
      body: JSON.stringify({ email, password: PASSWORD }),
      signal: AbortSignal.timeout(10_000),
    });

  async function registered(): Promise<string> {
    const email = `chaos-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
    await direct()
      .post('/auth/register')
      .set('x-forwarded-for', nextIp())
      .send({ email, password: PASSWORD })
      .expect(202);
    await relay();
    const link = sent.find(
      (m) => m.to === email && m.template === 'verify-email',
    )?.data.link;
    await direct()
      .post('/auth/verify-email')
      .set('x-forwarded-for', nextIp())
      .send({ token: new URL(link ?? 'http://x').searchParams.get('token') })
      .expect(204);
    return email;
  }
  const tokensOf = async (email: string) => {
    const res = await loginStatus(email);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      accessToken: string;
      refreshToken: string;
    };
    return body;
  };

  beforeAll(async () => {
    app = await apiApp(true);
    await compose('restart', 'authz-agent');
    await waitUntil(agentReady, (status) => status === 200, 15_000);
  });

  afterAll(async () => {
    await app.close();
  });

  it('auth-srv down → verify keeps working through Envoy; login fails; recovery after restart', async () => {
    const { accessToken } = await tokensOf(await registered());
    await app.close();
    const downAt = Date.now();
    try {
      // the agent verifies from its JWKS cache and stream-fed map: no call to auth-srv
      for (let i = 0; i < 15; i += 1) {
        expect((await viaEnvoy('/orders', accessToken)).status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      const login = await fetch(`${ENVOY}/auth/login`, { method: 'POST' });
      expect(login.status).toBeGreaterThanOrEqual(500);
    } finally {
      app = await apiApp(true);
    }
    const recoverMs = await timeUntil(
      () => viaEnvoy('/orders', accessToken).then((r) => r.status),
      (status) => status === 200,
      10_000,
    );
    record('auth-srv-down', {
      verifiedWhileDownMs: Date.now() - downAt - recoverMs,
      recoverMs,
    });
  });

  it('PG down → login answers 503 fast; tokens still pass Envoy; recovery without restart', async () => {
    const email = await registered();
    const { accessToken } = await tokensOf(email);
    let to503 = 0;
    let status = 0;
    let retryAfter: string | null = null;

    await withServiceStopped('postgres', async () => {
      const start = Date.now();
      const res = await loginStatus(email);
      to503 = Date.now() - start;
      status = res.status;
      retryAfter = res.headers.get('retry-after');
      expect((await viaEnvoy('/orders', accessToken)).status).toBe(200);
    });
    const recoverMs = await timeUntil(
      () => loginStatus(email).then((r) => r.status),
      (s) => s === 200,
      30_000,
    );
    record('postgres-down', { answerMs: to503, status, recoverMs });

    expect(status).toBe(503);
    expect(retryAfter).toBe('1');
    expect(to503).toBeLessThan(3000);
  });

  it('Redis down → login refused (lockout fails closed), refresh still works', async () => {
    const email = await registered();
    const { refreshToken } = await tokensOf(email);
    let login = 0;
    let refreshed = 0;

    await withServiceStopped('redis', async () => {
      login = (await loginStatus(email)).status;
      refreshed = (
        await fetch(`http://localhost:${AUTH_SRV_PORT}/auth/refresh`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-client-type': 'mobile',
            'x-forwarded-for': nextIp(),
          },
          body: JSON.stringify({ refreshToken }),
        })
      ).status;
    });
    const recoverMs = await timeUntil(
      () => loginStatus(email).then((r) => r.status),
      (s) => s === 200,
      15_000,
    );
    record('redis-down', {
      loginStatus: login,
      refreshStatus: refreshed,
      recoverMs,
    });

    expect(login).toBe(503);
    expect(refreshed).toBe(200);
  });

  it('worker down → the outbox keeps the backlog; a worker drains it on start', async () => {
    await app.close();
    app = await apiApp(false); // no consumers: like a fleet whose workers are all down
    const db = app.get(DataSource);
    const email = `chaos-backlog-${randomUUIDv7()}@test.local`;
    try {
      await direct()
        .post('/auth/register')
        .set('x-forwarded-for', nextIp())
        .send({ email, password: PASSWORD })
        .expect(202);
      const [{ n: pending }]: [{ n: number }] = await db.query(
        `SELECT count(*)::int AS n FROM nest_outbox.messages WHERE topic = 'identity.user.registered'`,
      );
      expect(pending).toBeGreaterThan(0);
    } finally {
      await app.close();
      app = await apiApp(true);
    }
    const drainMs = await timeUntil(
      async () => {
        await relay();
        return sent.some(
          (m) => m.to === email && m.template === 'verify-email',
        );
      },
      Boolean,
      10_000,
    );
    record('worker-down', { drainMs });
  });

  it('NATS down → audit delayed, not lost', async () => {
    const email = await registered();
    const db = app.get(DataSource);
    const rows = async () =>
      (
        (await db.query(
          `SELECT count(*)::int AS n FROM audit_logs a
             JOIN users u ON u.id = a.subject_user_id
            WHERE u.email = $1 AND a.action = 'session.login_failed'`,
          [email],
        )) as { n: number }[]
      )[0]?.n ?? 0;

    await withServiceStopped('nats', async () => {
      const res = await fetch(`http://localhost:${AUTH_SRV_PORT}/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': nextIp(),
        },
        body: JSON.stringify({ email, password: 'wrong-password-123' }),
      });
      expect(res.status).toBe(401); // the user's answer does not depend on NATS
      await relay();
      const [{ attempts }]: [{ attempts: number }] = await db.query(
        `SELECT max(attempts)::int AS attempts FROM nest_outbox.messages WHERE topic = 'audit.session.login_failed'`,
      );
      expect(attempts).toBeGreaterThan(0);
    });
    const writer = app.get(WriteAuditBatchUseCase);
    const landedMs = await timeUntil(
      async () => {
        await relay();
        await writer.execute();
        return rows();
      },
      (n) => n >= 1,
      60_000,
    );
    await relay();
    await writer.execute();
    record('nats-down', { landedAfterRestartMs: landedMs });

    expect(await rows()).toBe(1);
  });

  // keep the shared services up even if a drill above threw before its finally
  afterAll(async () => {
    for (const service of ['postgres', 'redis', 'nats'] as const)
      await startService(service).catch(() => undefined);
  });
});
