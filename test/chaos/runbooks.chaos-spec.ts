import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomUUIDv7 } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { OutboxRelay } from '@nestjs/outbox';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import request from 'supertest';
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
  GATEWAY_REDIS_URL,
  waitUntil,
} from '../gateway/support/gateway.js';
import { testRedisUrl } from '../integration/support/redis.js';
import { testDatabaseUrl } from '../integration/support/test-db.js';
import { record, timeUntil } from './support/chaos.js';

const PASSWORD = 'correct-horse-battery';
const JWKS_REFRESH_MS = 2000;
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.96.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
const signingKey = (kid: string) => ({
  kid,
  pem: generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .privateKey.export({ format: 'pem', type: 'pkcs8' })
    .toString(),
});
type Key = ReturnType<typeof signingKey>;

/**
 * Rehearsals of docs/ops/runbooks/*.md against the gateway stack. The agent is recreated with a
 * 2 s JWKS refresh (production: 5 min) and the app with a 60 s access TTL (production: 10 min),
 * so each wait in the runbook becomes seconds. Run: `pnpm build && pnpm test:chaos`.
 */
describe('runbook rehearsals (chaos)', () => {
  let app: NestExpressApplication | undefined;
  const sent: EmailMessage[] = [];

  const startApp = async (keys: Key[]) => {
    await app?.close();
    app = await createTestApp(
      {
        APP_ROLE: 'api',
        INTERNAL_API_TOKEN: GATEWAY_INTERNAL_TOKEN,
        REDIS_URL: GATEWAY_REDIS_URL,
        JWT_SIGNING_KEYS: keys,
        ACCESS_TOKEN_TTL_SECONDS: 60,
      },
      {
        imports: [
          IdentityHttpModule,
          SessionHttpModule,
          IdentityWorkerModule,
          RevocationWorkerModule,
        ],
        providers: [
          {
            token: EMAIL_SENDER,
            value: { send: async (m: EmailMessage) => void sent.push(m) },
          },
        ],
      },
    );
    await app.listen(AUTH_SRV_PORT, '0.0.0.0');
    return app;
  };
  const current = () => {
    if (!app) throw new Error('app not started');
    return app;
  };
  const direct = () => request(current().getHttpServer());
  const relay = () => current().get(OutboxRelay).runOnce();
  const viaEnvoy = async (token: string, path = '/orders') =>
    (
      await fetch(`${ENVOY}${path}`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status;
  const restartAgent = async () => {
    await compose('up', '-d', '--force-recreate', '--wait', 'authz-agent');
    await waitUntil(agentReady, (s) => s === 200, 20_000);
  };

  async function registered(): Promise<string> {
    const email = `rb-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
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
  const login = async (email: string) => {
    const res = await direct()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .set('x-client-type', 'mobile')
      .send({ email, password: PASSWORD })
      .expect(200);
    return {
      access: res.body.accessToken as string,
      refresh: res.body.refreshToken as string,
    };
  };
  const kidOf = (token: string) => decodeProtectedHeader(token).kid;

  beforeAll(async () => {
    process.env['GATEWAY_JWKS_REFRESH_MS'] = String(JWKS_REFRESH_MS);
  });

  afterAll(async () => {
    await app?.close();
    delete process.env['GATEWAY_JWKS_REFRESH_MS'];
    await compose('up', '-d', '--force-recreate', '--wait', 'authz-agent'); // back to 5 min
  });

  it('routine JWT rotation: no valid token is ever rejected', async () => {
    const k1 = signingKey(`k1-${Date.now()}`);
    const k2 = signingKey(`k2-${Date.now()}`);
    const checks: number[] = [];
    const check = async (token: string) => {
      const status = await viaEnvoy(token);
      checks.push(status);
      return status;
    };

    // 0. today: k1 signs
    await startApp([k1]);
    await restartAgent();
    const email = await registered();
    const t1 = (await login(email)).access;
    expect(kidOf(t1)).toBe(k1.kid);
    expect(await check(t1)).toBe(200);

    // 1. publish k2 in second position; k1 still signs
    await startApp([k1, k2]);
    await sleep(JWKS_REFRESH_MS * 2 + 500); // every agent has refreshed at least once
    expect(await check(t1)).toBe(200);

    // 2. promote k2: new tokens are signed with it, k1 tokens stay valid
    await startApp([k2, k1]);
    const t2 = (await login(email)).access;
    expect(kidOf(t2)).toBe(k2.kid);
    expect(await check(t2)).toBe(200);
    expect(await check(t1)).toBe(200);

    // 3. after the access TTL every k1 token has expired: retire k1
    const t1Exp = Number(decodeJwt(t1).exp) * 1000;
    await sleep(Math.max(0, t1Exp - Date.now()) + 1000);
    await startApp([k2]);
    await sleep(JWKS_REFRESH_MS * 2 + 500);
    expect(await check(t2)).toBe(200);

    expect(checks.every((s) => s === 200)).toBe(true);
    record('runbook-jwt-rotation-routine', {
      checks: checks.length,
      rejected: 0,
    });
  });

  it('emergency JWT rotation: tokens of the leaked key are rejected; refresh keeps users signed in', async () => {
    const leaked = signingKey(`leaked-${Date.now()}`);
    const fresh = signingKey(`fresh-${Date.now()}`);
    await startApp([leaked]);
    await restartAgent();
    const email = await registered();
    const { access, refresh } = await login(email);
    expect(await viaEnvoy(access)).toBe(200);

    // remove the leaked key at once and roll the gateway (agents reload JWKS on start)
    await startApp([fresh]);
    const started = Date.now();
    await restartAgent();
    const rejectedMs = await timeUntil(
      () => viaEnvoy(access),
      (s) => s === 401,
      10_000,
    );

    const refreshed = await direct()
      .post('/auth/refresh')
      .set('x-client-type', 'mobile')
      .set('x-forwarded-for', nextIp())
      .send({ refreshToken: refresh })
      .expect(200);
    const renewed = refreshed.body.accessToken as string;
    expect(kidOf(renewed)).toBe(fresh.kid);
    expect(await viaEnvoy(renewed)).toBe(200);
    record('runbook-jwt-rotation-emergency', {
      rolloutToRejectedMs: Date.now() - started,
      afterAgentReadyMs: rejectedMs,
    });
  });

  it('mass revocation: ops:revoke --org rejects every org token through Envoy within 5 s', async () => {
    const key = signingKey(`k-${Date.now()}`);
    await startApp([key]);
    await restartAgent();
    const email = await registered();
    const { access } = await login(email);
    const { body: org } = await direct()
      .post('/iam/orgs')
      .set('authorization', `Bearer ${access}`)
      .send({ name: 'Rehearsal', slug: `rb-${randomUUIDv7().slice(-12)}` })
      .expect(201);
    const scoped = (
      await direct()
        .post('/auth/session/organization')
        .set('authorization', `Bearer ${access}`)
        .send({ orgId: org.id })
        .expect(200)
    ).body.accessToken as string;
    expect(await viaEnvoy(scoped)).toBe(200);

    const started = Date.now();
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['dist/ops/revoke.js', '--org', org.id],
      {
        env: {
          ...process.env,
          DATABASE_URL: testDatabaseUrl(),
          DATABASE_DIRECT_URL: testDatabaseUrl(),
          REDIS_URL: testRedisUrl(),
          LOG_LEVEL: 'error',
        },
      },
    );
    expect(JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}')).toMatchObject({
      orgs: 1,
    });
    // the fleet's workers relay; here the in-process app plays the worker
    const rejectedMs = await timeUntil(
      async () => {
        await relay();
        return viaEnvoy(scoped);
      },
      (s) => s === 401,
      5000,
    );
    record('runbook-mass-revocation-org', {
      cliToRejectedMs: Date.now() - started,
      afterCliMs: rejectedMs,
    });
  });
});
