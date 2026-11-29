import { randomUUIDv7 } from 'node:crypto';
import { OutboxRelay } from '@nestjs/outbox';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { MetricsRegistry } from '../../src/shared/infrastructure/metrics/metrics-registry.js';
import {
  EMAIL_SENDER,
  type EmailMessage,
} from '../../src/modules/identity/application/ports.js';
import { IdentityWorkerModule } from '../../src/modules/identity/identity-worker.module.js';
import { createTestApp } from './support/create-app.js';
import { IdentityHttpModule } from '../../src/modules/identity/identity-http.module.js';
import { SessionHttpModule } from '../../src/modules/session/session-http.module.js';

const PASSWORD = 'correct-horse-battery';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.93.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};

/**
 * Threats from the roadmap's security list that no other suite covers
 * (docs/security-test-matrix.md maps every threat to its test).
 */
describe('security (e2e)', () => {
  let app: NestExpressApplication;
  const sent: EmailMessage[] = [];

  beforeAll(async () => {
    app = await createTestApp(
      { APP_ROLE: 'api' },
      {
        imports: [IdentityHttpModule, SessionHttpModule, IdentityWorkerModule],
        providers: [
          {
            token: EMAIL_SENDER,
            value: { send: async (m: EmailMessage) => void sent.push(m) },
          },
        ],
      },
    );
  });

  afterAll(async () => {
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  async function registered(verify = false): Promise<string> {
    const email = `sec-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
    await http()
      .post('/auth/register')
      .set('x-forwarded-for', nextIp())
      .send({ email, password: PASSWORD })
      .expect(202);
    if (!verify) return email;
    await app.get(OutboxRelay).runOnce();
    const link = sent.find(
      (m) => m.to === email && m.template === 'verify-email',
    )?.data.link;
    await http()
      .post('/auth/verify-email')
      .set('x-forwarded-for', nextIp())
      .send({ token: new URL(link ?? 'http://x').searchParams.get('token') })
      .expect(204);
    return email;
  }
  const login = (email: string, password: string, ip = nextIp()) =>
    http()
      .post('/auth/login')
      .set('x-forwarded-for', ip)
      .set('x-client-type', 'mobile')
      .send({ email, password });
  const failures = async () => {
    const line = (await app.get(MetricsRegistry).metrics())
      .split('\n')
      .find((l) =>
        l.startsWith(
          'auth_login_failures_total{reason="invalid_credentials"} ',
        ),
      );
    return line ? Number(line.split(' ')[1]) : 0;
  };

  it('brute force: the 5th wrong password locks the account; the right password then gets 423', async () => {
    const email = await registered();

    // a new IP each time: the per-IP limiters are not what stops this attacker
    for (let i = 0; i < 5; i += 1)
      await login(email, `wrong-password-${i}`).expect(401);

    const locked = await login(email, PASSWORD).expect(423);
    expect(locked.body.code).toBe('IDENTITY.ACCOUNT_LOCKED');
  });

  it('brute force from one IP: the per-IP+email limit answers 429 before any more guessing', async () => {
    const email = await registered();
    const ip = nextIp();

    for (let i = 0; i < 5; i += 1)
      await login(email, `wrong-password-${i}`, ip).expect((res) =>
        expect([401, 423]).toContain(res.status),
      );
    const blocked = await login(email, 'wrong-password-x', ip).expect(429);

    expect(blocked.body.code).toBe('COMMON.RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('credential stuffing: many emails from one IP hit the per-IP limit, and every failure is counted', async () => {
    const ip = nextIp();
    const before = await failures();
    const statuses: number[] = [];

    for (let i = 0; i < 21; i += 1)
      statuses.push(
        (
          await login(
            `stuffed-${i}-${randomUUIDv7()}@victims.test`,
            PASSWORD,
            ip,
          )
        ).status,
      );

    expect(statuses.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(statuses[20]).toBe(429);
    // the WAF CAPTCHA signal: one failure per answered attempt
    expect(await failures()).toBe(before + 20);
  });

  it('cross-tenant IDOR: an org A token on every org-scoped route of org B → 403 ACCESS.ORG_MISMATCH', async () => {
    const ownerWithOrg = async () => {
      const email = await registered(true);
      const token = (await login(email, PASSWORD).expect(200)).body
        .accessToken as string;
      const { body: org } = await http()
        .post('/iam/orgs')
        .set(auth(token))
        .send({ name: 'Tenant', slug: `t-${randomUUIDv7().slice(-12)}` })
        .expect(201);
      const scoped = await http()
        .post('/auth/session/organization')
        .set(auth(token))
        .send({ orgId: org.id })
        .expect(200);
      return {
        orgId: org.id as string,
        token: scoped.body.accessToken as string,
      };
    };
    const a = await ownerWithOrg();
    const b = await ownerWithOrg();
    const someId = randomUUIDv7();
    const routes: [string, string, object?][] = [
      ['get', `/iam/orgs/${b.orgId}/members`],
      [
        'patch',
        `/iam/orgs/${b.orgId}/members/${someId}`,
        { status: 'suspended' },
      ],
      ['delete', `/iam/orgs/${b.orgId}/members/${someId}`],
      ['get', `/iam/orgs/${b.orgId}/roles`],
      [
        'post',
        `/iam/orgs/${b.orgId}/roles`,
        { key: 'x1', name: 'X', permissions: [] },
      ],
      ['patch', `/iam/orgs/${b.orgId}/roles/${someId}`, { name: 'Y' }],
      ['delete', `/iam/orgs/${b.orgId}/roles/${someId}`],
      ['get', `/iam/orgs/${b.orgId}/invitations`],
      [
        'post',
        `/iam/orgs/${b.orgId}/invitations`,
        { email: 'x@y.test', roleIds: [] },
      ],
      ['delete', `/iam/orgs/${b.orgId}/invitations/${someId}`],
      ['patch', `/iam/orgs/${b.orgId}/settings`, { mfaRequired: true }],
      ['get', `/iam/orgs/${b.orgId}/audit`],
    ];

    for (const [method, path, body] of routes) {
      const req =
        method === 'get'
          ? http().get(path)
          : method === 'post'
            ? http().post(path)
            : method === 'patch'
              ? http().patch(path)
              : http().delete(path);
      const res = await req.set(auth(a.token)).send(body ?? {});
      expect({ path, method, status: res.status, code: res.body.code }).toEqual(
        {
          path,
          method,
          status: 403,
          code: 'ACCESS.ORG_MISMATCH',
        },
      );
    }
  });
});
