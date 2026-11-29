import { randomUUIDv7 } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { OutboxRelay } from '@nestjs/outbox';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { decodeJwt } from 'jose';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { parseAgentConfig } from '../../src/agent/agent-config.js';
import { type RunningAgent, startAgent } from '../../src/agent/agent.js';
import {
  EMAIL_SENDER,
  type EmailMessage,
} from '../../src/modules/identity/application/ports.js';
import { IdentityHttpModule } from '../../src/modules/identity/identity-http.module.js';
import { IdentityWorkerModule } from '../../src/modules/identity/identity-worker.module.js';
import { OrganizationWorkerModule } from '../../src/modules/organization/organization-worker.module.js';
import { RevocationWorkerModule } from '../../src/modules/revocation/revocation-worker.module.js';
import { SessionHttpModule } from '../../src/modules/session/session-http.module.js';
import { testRedisUrl } from '../integration/support/redis.js';
import { createTestApp, testConfig } from './support/create-app.js';

const INTERNAL = 'e'.repeat(32);
const PASSWORD = 'correct-horse-battery';
const STALE = 'Bearer error="invalid_token", error_description="token_stale"';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.83.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};

describe('authz-agent against auth-srv (e2e)', () => {
  let app: NestExpressApplication;
  const sent: EmailMessage[] = [];
  const agents: RunningAgent[] = [];

  beforeAll(async () => {
    app = await createTestApp(
      { APP_ROLE: 'api', INTERNAL_API_TOKEN: INTERNAL },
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
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await Promise.all(agents.map((a) => a.stop()));
    await app.close();
  });

  async function agent(redisUrl = testRedisUrl()): Promise<RunningAgent> {
    const { port } = app.getHttpServer().address() as AddressInfo;
    const { JWT_ISSUER, JWT_AUDIENCE } = testConfig();
    const config = parseAgentConfig({
      AUTH_API_URL: `http://127.0.0.1:${port}`,
      INTERNAL_API_TOKEN: INTERNAL,
      REDIS_URL: redisUrl,
      JWT_ISSUER,
      JWT_AUDIENCE,
      AGENT_PORT: '0',
      AGENT_ADMIN_PORT: '0',
      AGENT_METRICS_PORT: '0',
      LOG_LEVEL: 'error',
    });
    if (!config.ok) throw new Error(config.error);
    const running = await startAgent(config.value);
    agents.push(running);
    return running;
  }
  const check = async (a: RunningAgent, token: string, path = '/orders') => {
    const res = await fetch(`http://127.0.0.1:${a.authzAddress}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    return { status: res.status, headers: res.headers };
  };
  async function untilRejected(a: RunningAgent, token: string) {
    const start = Date.now();
    for (;;) {
      const res = await check(a, token);
      if (res.status === 401) return res;
      if (Date.now() - start > 5000)
        throw new Error(`still ${res.status} after 5000ms`);
      await sleep(100);
    }
  }

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const relay = () => app.get(OutboxRelay).runOnce();
  const tokenOf = (link: string | undefined) =>
    new URL(link ?? 'http://x').searchParams.get('token');

  async function registered(): Promise<string> {
    const email = `agent-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
    await http()
      .post('/auth/register')
      .set('x-forwarded-for', nextIp())
      .send({ email, password: PASSWORD })
      .expect(202);
    await relay();
    const link = sent.find(
      (m) => m.to === email && m.template === 'verify-email',
    )?.data.link;
    await http()
      .post('/auth/verify-email')
      .set('x-forwarded-for', nextIp())
      .send({ token: tokenOf(link) })
      .expect(204);
    return email;
  }
  async function login(email: string): Promise<string> {
    const res = await http()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .set('x-client-type', 'mobile')
      .send({ email, password: PASSWORD })
      .expect(200);
    return res.body.accessToken as string;
  }
  const switchTo = async (token: string, orgId: string) =>
    (
      await http()
        .post('/auth/session/organization')
        .set(auth(token))
        .send({ orgId })
        .expect(200)
    ).body.accessToken as string;

  /** An owner and an invited member, both holding org-scoped tokens. */
  async function orgWithMember() {
    const ownerToken = await login(await registered());
    const { body: org } = await http()
      .post('/iam/orgs')
      .set(auth(ownerToken))
      .send({ name: 'Acme', slug: `a-${randomUUIDv7().slice(-12)}` })
      .expect(201);
    const owner = await switchTo(ownerToken, org.id);
    const { body } = await http()
      .get(`/iam/orgs/${org.id}/roles`)
      .set(auth(owner))
      .expect(200);
    const memberRole =
      (body.roles as { id: string; key: string }[]).find(
        (r) => r.key === 'member',
      )?.id ?? '';
    const email = await registered();
    await http()
      .post(`/iam/orgs/${org.id}/invitations`)
      .set(auth(owner))
      .send({ email, roleIds: [memberRole] })
      .expect(202);
    await relay();
    const link = sent.find(
      (m) => m.to === email && m.template === 'org-invitation',
    )?.data.link;
    const memberToken = await login(email);
    await http()
      .post('/iam/invitations/accept')
      .set(auth(memberToken))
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

  it('agent rejects a remotely revoked device within 5s', async () => {
    const a = await agent();
    const email = await registered();
    const deviceA = await login(email);
    const deviceB = await login(email);
    expect((await check(a, deviceB)).status).toBe(200);

    await http()
      .delete(`/iam/me/sessions/${decodeJwt(deviceB)['sid'] as string}`)
      .set(auth(deviceA))
      .expect(204);
    await relay();
    const res = await untilRejected(a, deviceB);

    expect(res.headers.get('www-authenticate')).toBe(STALE);
    expect((await check(a, deviceA)).status).toBe(200);
  });

  it('agent rejects a suspended member within 5s with Redis unreachable for the agent', async () => {
    const a = await agent('redis://127.0.0.1:1/0');
    const { orgId, owner, membershipId, member } = await orgWithMember();
    expect((await check(a, member)).status).toBe(200);

    await http()
      .patch(`/iam/orgs/${orgId}/members/${membershipId}`)
      .set(auth(owner))
      .send({ status: 'suspended' })
      .expect(204);
    await relay();
    const res = await untilRejected(a, member);

    expect(res.headers.get('www-authenticate')).toBe(STALE);
    expect((await check(a, owner)).status).toBe(200);
  });

  it('agent headers match the token', async () => {
    const a = await agent();
    const { orgId, owner } = await orgWithMember();
    const claims = decodeJwt(owner);

    const res = await check(a, owner);

    expect(res.status).toBe(200);
    expect(res.headers.get('x-cornal-user')).toBe(claims.sub);
    expect(res.headers.get('x-cornal-session')).toBe(claims['sid']);
    expect(res.headers.get('x-cornal-org')).toBe(orgId);
    expect(res.headers.get('x-cornal-pcv')).toBe(String(claims['pcv']));
    expect(res.headers.get('x-cornal-pbits')).toBe(claims['pbits']);
  });
});
