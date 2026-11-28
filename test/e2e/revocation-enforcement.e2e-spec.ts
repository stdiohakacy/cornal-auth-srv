import { randomUUIDv7 } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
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
import { createTestApp } from './support/create-app.js';

let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.82.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
const PASSWORD = 'correct-horse-battery';

type Tokens = { access: string; refresh: string };

describe('revocation enforcement in AccessTokenGuard (e2e)', () => {
  let app: NestExpressApplication;
  const sent: EmailMessage[] = [];

  beforeAll(async () => {
    app = await createTestApp(
      { APP_ROLE: 'api' },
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
  });

  afterAll(async () => {
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const relay = () => app.get(OutboxRelay).runOnce();
  const tokenOf = (link: string | undefined) =>
    new URL(link ?? 'http://x').searchParams.get('token');
  /** A route behind AccessTokenGuard only (no throttler, no org scope). */
  const probe = (token: string) =>
    http().get('/iam/me/organizations').set(auth(token));

  /** Polls `probe` until it answers 401; returns the response and the elapsed ms. */
  async function untilRejected(token: string, withinMs: number) {
    const start = Date.now();
    for (;;) {
      const res = await probe(token);
      if (res.status === 401) return { res, elapsedMs: Date.now() - start };
      if (Date.now() - start > withinMs)
        throw new Error(`still ${res.status} after ${withinMs}ms`);
      await sleep(50);
    }
  }

  async function registered(): Promise<string> {
    const email = `rev-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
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
  async function login(email: string): Promise<Tokens> {
    const res = await http()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .set('x-client-type', 'mobile')
      .send({ email, password: PASSWORD })
      .expect(200);
    return { access: res.body.accessToken, refresh: res.body.refreshToken };
  }
  const switchTo = (token: string, orgId: string) =>
    http().post('/auth/session/organization').set(auth(token)).send({ orgId });
  async function ownerWithOrg() {
    const tokens = await login(await registered());
    const { body: org } = await http()
      .post('/iam/orgs')
      .set(auth(tokens.access))
      .send({ name: 'Acme', slug: `r-${randomUUIDv7().slice(-12)}` })
      .expect(201);
    const token = (await switchTo(tokens.access, org.id)).body
      .accessToken as string;
    const { body } = await http()
      .get(`/iam/orgs/${org.id}/roles`)
      .set(auth(token))
      .expect(200);
    const memberRole =
      (body.roles as { id: string; key: string }[]).find(
        (r) => r.key === 'member',
      )?.id ?? '';
    return { orgId: org.id as string, token, memberRole };
  }
  async function memberOf(owner: Awaited<ReturnType<typeof ownerWithOrg>>) {
    const email = await registered();
    await http()
      .post(`/iam/orgs/${owner.orgId}/invitations`)
      .set(auth(owner.token))
      .send({ email, roleIds: [owner.memberRole] })
      .expect(202);
    await relay();
    const link = sent.find(
      (m) => m.to === email && m.template === 'org-invitation',
    )?.data.link;
    const tokens = await login(email);
    await http()
      .post('/iam/invitations/accept')
      .set(auth(tokens.access))
      .send({ token: tokenOf(link) })
      .expect(200);
    const [row]: [{ id: string }] = await app
      .get(DataSource)
      .query(
        'SELECT m.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND u.email = $2',
        [owner.orgId, email],
      );
    const scoped = (await switchTo(tokens.access, owner.orgId)).body
      .accessToken as string;
    return { membershipId: row.id, tokens: { ...tokens, access: scoped } };
  }

  it("rejects a suspended member's old token within 1s, then refresh drops the org", async () => {
    const owner = await ownerWithOrg();
    const member = await memberOf(owner);
    await probe(member.tokens.access).expect(200);

    await http()
      .patch(`/iam/orgs/${owner.orgId}/members/${member.membershipId}`)
      .set(auth(owner.token))
      .send({ status: 'suspended' })
      .expect(204);
    const t0 = Date.now();
    await relay();
    const { res } = await untilRejected(member.tokens.access, 1000);

    expect(Date.now() - t0).toBeLessThan(1000);
    expect(res.headers['www-authenticate']).toContain('token_stale');

    const refreshed = await http()
      .post('/auth/refresh')
      .set('x-client-type', 'mobile')
      .send({ refreshToken: member.tokens.refresh })
      .expect(200);
    const access = refreshed.body.accessToken as string;
    expect(decodeJwt(access)['org']).toBeUndefined();
    await http()
      .get(`/iam/orgs/${owner.orgId}/members`)
      .set(auth(access))
      .expect(403);
    const switched = await switchTo(access, owner.orgId);
    expect(switched.status).toBe(403);
    expect(switched.body.code).toBe('ORG.NOT_MEMBER');
  });

  it("rejects a remotely revoked device's access token within 1s", async () => {
    const email = await registered();
    const deviceA = await login(email);
    const deviceB = await login(email);
    const sidOfB = decodeJwt(deviceB.access)['sid'] as string;

    await http()
      .delete(`/iam/me/sessions/${sidOfB}`)
      .set(auth(deviceA.access))
      .expect(204);
    const t0 = Date.now();
    await relay();
    await untilRejected(deviceB.access, 1000);

    expect(Date.now() - t0).toBeLessThan(1000);
    await probe(deviceA.access).expect(200);
  });

  it('keeps accepting tokens nobody revoked', async () => {
    const bystander = await login(await registered());
    const owner = await ownerWithOrg();
    const member = await memberOf(owner);

    await http()
      .patch(`/iam/orgs/${owner.orgId}/members/${member.membershipId}`)
      .set(auth(owner.token))
      .send({ status: 'suspended' })
      .expect(204);
    await relay();
    await untilRejected(member.tokens.access, 1000);

    await probe(bystander.access).expect(200);
    await probe(owner.token).expect(200);
  });
});
