import { randomUUIDv7 } from 'node:crypto';
import { OutboxRelay } from '@nestjs/outbox';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { decodeJwt } from 'jose';
import request from 'supertest';
import { DataSource } from 'typeorm';
import {
  EMAIL_SENDER,
  type EmailMessage,
} from '../../src/modules/identity/application/ports.js';
import { IdentityHttpModule } from '../../src/modules/identity/identity-http.module.js';
import { IdentityWorkerModule } from '../../src/modules/identity/identity-worker.module.js';
import { OrganizationWorkerModule } from '../../src/modules/organization/organization-worker.module.js';
import { RevocationWorkerModule } from '../../src/modules/revocation/revocation-worker.module.js';
import { SessionHttpModule } from '../../src/modules/session/session-http.module.js';
import { record } from '../chaos/support/chaos.js';
import { createTestApp } from '../e2e/support/create-app.js';
import { createTestRedis } from '../integration/support/redis.js';
import {
  agentReady,
  agentWorkerPids,
  AUTH_SRV_PORT,
  compose,
  ENVOY,
  GATEWAY_INTERNAL_TOKEN,
  GATEWAY_REDIS_URL,
  waitUntil,
} from './support/gateway.js';

const PASSWORD = 'correct-horse-battery';
const STALE = 'Bearer error="invalid_token", error_description="token_stale"';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.84.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};

type Echo = { path: string; headers: Record<string, string | undefined> };

/** Through Envoy: the gateway under test. */
const viaEnvoy = (
  path: string,
  init: {
    token?: string;
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
) =>
  fetch(`${ENVOY}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      ...(init.body === undefined
        ? {}
        : { 'content-type': 'application/json' }),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });

describe('Envoy gateway with the authz-agent (gateway)', () => {
  let app: NestExpressApplication;
  const sent: EmailMessage[] = [];

  beforeAll(async () => {
    // redis-gw outlives runs (stopped, not removed): clear throttle counters like global setup does
    const gatewayRedis = createTestRedis(GATEWAY_REDIS_URL);
    await gatewayRedis.connect();
    await gatewayRedis.flushdb();
    gatewayRedis.disconnect();

    app = await createTestApp(
      {
        APP_ROLE: 'api',
        INTERNAL_API_TOKEN: GATEWAY_INTERNAL_TOKEN,
        REDIS_URL: GATEWAY_REDIS_URL,
      },
      {
        imports: [
          IdentityHttpModule,
          SessionHttpModule,
          IdentityWorkerModule,
          OrganizationWorkerModule,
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
    // Each run signs with a fresh ephemeral key. A long-lived agent that refetched JWKS for an
    // unknown kid less than 30s ago would reject it until the gap passes: start it clean.
    await compose('restart', 'authz-agent');
    await waitUntil(agentReady, (status) => status === 200, 15_000);
  });

  afterAll(async () => {
    await compose('start', 'redis-gw', 'authz-agent');
    await app.close();
  });

  // Account setup goes straight to the app (trusted loopback X-Forwarded-For), not through Envoy.
  const direct = () => request(app.getHttpServer());
  const relay = () => app.get(OutboxRelay).runOnce();
  const tokenOf = (link: string | undefined) =>
    new URL(link ?? 'http://x').searchParams.get('token');

  async function registered(): Promise<string> {
    const email = `gw-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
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
      .send({ token: tokenOf(link) })
      .expect(204);
    return email;
  }
  async function login(email: string): Promise<string> {
    const res = await direct()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .set('x-client-type', 'mobile')
      .send({ email, password: PASSWORD })
      .expect(200);
    return res.body.accessToken as string;
  }
  const switchTo = async (token: string, orgId: string) =>
    (
      await direct()
        .post('/auth/session/organization')
        .set('authorization', `Bearer ${token}`)
        .send({ orgId })
        .expect(200)
    ).body.accessToken as string;

  async function orgWithMember() {
    const ownerToken = await login(await registered());
    const { body: org } = await direct()
      .post('/iam/orgs')
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Acme', slug: `g-${randomUUIDv7().slice(-12)}` })
      .expect(201);
    const owner = await switchTo(ownerToken, org.id);
    const { body } = await direct()
      .get(`/iam/orgs/${org.id}/roles`)
      .set('authorization', `Bearer ${owner}`)
      .expect(200);
    const memberRole =
      (body.roles as { id: string; key: string }[]).find(
        (r) => r.key === 'member',
      )?.id ?? '';
    const email = await registered();
    await direct()
      .post(`/iam/orgs/${org.id}/invitations`)
      .set('authorization', `Bearer ${owner}`)
      .send({ email, roleIds: [memberRole] })
      .expect(202);
    await relay();
    const link = sent.find(
      (m) => m.to === email && m.template === 'org-invitation',
    )?.data.link;
    const memberToken = await login(email);
    await direct()
      .post('/iam/invitations/accept')
      .set('authorization', `Bearer ${memberToken}`)
      .send({ token: tokenOf(link) })
      .expect(200);
    const [row]: [{ id: string }] = await app
      .get(DataSource)
      .query(
        'SELECT m.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND u.email = $2',
        [org.id, email],
      );
    return {
      orgId: org.id as string,
      owner,
      membershipId: row.id,
      member: await switchTo(memberToken, org.id),
    };
  }

  /** Polls `/orders` through Envoy until 401; fails after `withinMs`. */
  const untilRejected = (token: string, withinMs: number) =>
    waitUntil(
      () => viaEnvoy('/orders', { token }),
      (res) => res.status === 401,
      withinMs,
    );

  it('forwards a valid request with x-cornal headers to the upstream', async () => {
    const token = await login(await registered());

    const res = await viaEnvoy('/orders', { token });
    const echo = (await res.json()) as Echo;

    expect(res.status).toBe(200);
    expect(echo.path).toBe('/orders');
    expect(echo.headers['x-cornal-user']).toBe(decodeJwt(token).sub);
    expect(echo.headers['x-cornal-session']).toBe(decodeJwt(token)['sid']);
  });

  it("the cluster primary aggregates both workers' decision counts", async () => {
    const allowed = async () => {
      const text = await (await fetch('http://127.0.0.1:9902/metrics')).text();
      const line = text
        .split('\n')
        .find((l) => l.startsWith('authz_decisions_total{result="allow"}'));
      return line ? Number(line.split(' ')[1]) : 0;
    };
    const token = await login(await registered());
    const before = await allowed();

    // AGENT_WORKERS=2: requests spread over both workers; one worker alone would see about half
    for (let i = 0; i < 40; i += 1)
      expect((await viaEnvoy('/orders', { token })).status).toBe(200);

    expect(await allowed()).toBeGreaterThanOrEqual(before + 40);
  });

  it('strips client x-cornal-* headers', async () => {
    const token = await login(await registered());

    const res = await viaEnvoy('/orders', {
      token,
      headers: {
        'x-cornal-org': 'spoofed-org',
        'x-cornal-user': 'attacker',
        'X-Cornal-Pbits': '__8',
      },
    });
    const echo = (await res.json()) as Echo;

    expect(res.status).toBe(200);
    expect(echo.headers['x-cornal-user']).toBe(decodeJwt(token).sub);
    expect(echo.headers['x-cornal-org']).toBeUndefined();
    expect(echo.headers['x-cornal-pbits']).toBeUndefined();
  });

  it('rejects a missing token with 401 without reaching the upstream', async () => {
    const res = await viaEnvoy('/orders');

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      'Bearer error="invalid_token"',
    );
    expect(await res.text()).not.toContain('"headers"');
  });

  it('never proxies /internal', async () => {
    for (const path of [
      '/internal/revocations?snapshot=1',
      '/internal',
      '//internal/revocations?snapshot=1',
    ]) {
      const res = await viaEnvoy(path, {
        headers: { 'x-internal-token': GATEWAY_INTERNAL_TOKEN },
      });
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
    }
  });

  it('does not run ext_authz on /auth and /.well-known', async () => {
    const jwks = await viaEnvoy('/.well-known/jwks.json', { token: 'junk' });
    expect(jwks.status).toBe(200);

    const loginRes = await viaEnvoy('/auth/login', {
      method: 'POST',
      token: 'junk',
      headers: { 'x-client-type': 'mobile' },
      body: { email: 'nobody@test.local', password: 'wrong-password-123' },
    });
    expect(loginRes.status).toBe(401);
    expect(((await loginRes.json()) as { code?: string }).code).toBe(
      'IDENTITY.INVALID_CREDENTIALS',
    );
  });

  it('rejects a revoked device through Envoy within 5s', async () => {
    const email = await registered();
    const deviceA = await login(email);
    const deviceB = await login(email);
    expect((await viaEnvoy('/orders', { token: deviceB })).status).toBe(200);

    const started = Date.now();
    const revoke = await viaEnvoy(
      `/iam/me/sessions/${decodeJwt(deviceB)['sid'] as string}`,
      { method: 'DELETE', token: deviceA },
    );
    expect(revoke.status).toBe(204);
    await relay();
    const res = await untilRejected(deviceB, 5000);
    record('revocation-stream', { revokeToRejectedMs: Date.now() - started });

    expect(res.headers.get('www-authenticate')).toBe(STALE);
    expect((await viaEnvoy('/orders', { token: deviceA })).status).toBe(200);
  });

  it('rejects a suspended member through Envoy within 5s with Redis stopped', async () => {
    const { orgId, owner, membershipId, member } = await orgWithMember();
    expect((await viaEnvoy('/orders', { token: member })).status).toBe(200);

    await compose('stop', 'redis-gw');
    try {
      const started = Date.now();
      const suspend = await viaEnvoy(
        `/iam/orgs/${orgId}/members/${membershipId}`,
        { method: 'PATCH', token: owner, body: { status: 'suspended' } },
      );
      expect(suspend.status).toBe(204);
      await relay();
      const res = await untilRejected(member, 5000);
      record('revocation-snapshot-fallback', {
        suspendToRejectedMs: Date.now() - started,
      });

      expect(res.headers.get('www-authenticate')).toBe(STALE);
      expect((await viaEnvoy('/orders', { token: owner })).status).toBe(200);
    } finally {
      await compose('start', 'redis-gw');
      // the app's Redis client reconnects with backoff; later setup needs it (throttler)
      await waitUntil(
        async () => (await direct().get('/health/ready')).status,
        (status) => status === 200,
        15_000,
      );
    }
  });

  it('keeps serving when an agent worker dies, and replaces it', async () => {
    const token = await login(await registered());
    const workers = () => agentWorkerPids().then((pids) => pids.length);
    expect(await workers()).toBe(2);
    const [victim] = await agentWorkerPids();

    await compose('exec', '-T', 'authz-agent', 'kill', '-9', String(victim));

    for (let i = 0; i < 20; i += 1) {
      expect((await viaEnvoy('/orders', { token })).status).toBe(200);
    }
    await waitUntil(workers, (count) => count === 2, 5000);
    expect(await agentWorkerPids()).not.toContain(victim);
  });

  it('denies with 503 when the agent is down', async () => {
    const token = await login(await registered());

    await compose('stop', 'authz-agent');
    try {
      expect((await viaEnvoy('/orders', { token })).status).toBe(503);
    } finally {
      await compose('start', 'authz-agent');
      await waitUntil(agentReady, (status) => status === 200, 15_000);
    }
  });
});
