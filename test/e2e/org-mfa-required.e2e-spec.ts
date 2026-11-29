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
import {
  base32Decode,
  totpCode,
  totpStep,
} from '../../src/modules/mfa/domain/totp.js';
import { OrganizationWorkerModule } from '../../src/modules/organization/organization-worker.module.js';
import { RevocationWorkerModule } from '../../src/modules/revocation/revocation-worker.module.js';
import { SessionHttpModule } from '../../src/modules/session/session-http.module.js';
import { createTestApp } from './support/create-app.js';

const PASSWORD = 'correct-horse-battery';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.88.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
const codeAt = (secret: string, offset: number) =>
  totpCode(base32Decode(secret), totpStep(Date.now()) + offset);

type Tokens = { access: string; refresh: string };

describe('org mfa_required (e2e)', () => {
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
  const tokensOf = (body: { accessToken: string; refreshToken: string }) => ({
    access: body.accessToken,
    refresh: body.refreshToken,
  });

  async function registered(): Promise<string> {
    const email = `omfa-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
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
  const login = (email: string) =>
    http()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .set('x-client-type', 'mobile')
      .send({ email, password: PASSWORD })
      .expect(200);
  const switchTo = (token: string, orgId: string) =>
    http().post('/auth/session/organization').set(auth(token)).send({ orgId });
  const refresh = (refreshToken: string) =>
    http()
      .post('/auth/refresh')
      .set('x-client-type', 'mobile')
      .send({ refreshToken })
      .expect(200);
  const members = (token: string, orgId: string) =>
    http().get(`/iam/orgs/${orgId}/members`).set(auth(token));

  async function untilRejected(token: string, orgId: string, withinMs: number) {
    const start = Date.now();
    for (;;) {
      const res = await members(token, orgId);
      if (res.status === 401) return res;
      if (Date.now() - start > withinMs)
        throw new Error(`still ${res.status} after ${withinMs}ms`);
      await sleep(50);
    }
  }

  /** Owner with an org; then enrolls MFA and signs in again through the challenge. */
  async function ownerWithMfa() {
    const email = await registered();
    const pwdToken = (await login(email)).body.accessToken as string;
    const { body: org } = await http()
      .post('/iam/orgs')
      .set(auth(pwdToken))
      .send({ name: 'Acme', slug: `o-${randomUUIDv7().slice(-12)}` })
      .expect(201);
    const started = await http()
      .post('/iam/me/mfa/totp')
      .set(auth(pwdToken))
      .set('x-forwarded-for', nextIp())
      .expect(201);
    await http()
      .post('/iam/me/mfa/totp/confirm')
      .set(auth(pwdToken))
      .set('x-forwarded-for', nextIp())
      .send({ code: codeAt(started.body.secret, 0) })
      .expect(200);
    const challenge = await login(email);
    const verified = await http()
      .post('/auth/mfa/verify')
      .set('x-forwarded-for', nextIp())
      .set('x-client-type', 'mobile')
      .send({
        challengeId: challenge.body.challengeId,
        code: codeAt(started.body.secret, 1),
      })
      .expect(200);
    const scoped = (await switchTo(verified.body.accessToken, org.id)).body
      .accessToken as string;
    return {
      orgId: org.id as string,
      tokens: { access: scoped, refresh: verified.body.refreshToken as string },
    };
  }

  async function passwordOnlyMember(orgId: string, ownerToken: string) {
    const { body } = await http()
      .get(`/iam/orgs/${orgId}/roles`)
      .set(auth(ownerToken))
      .expect(200);
    const memberRole =
      (body.roles as { id: string; key: string }[]).find(
        (r) => r.key === 'member',
      )?.id ?? '';
    const email = await registered();
    await http()
      .post(`/iam/orgs/${orgId}/invitations`)
      .set(auth(ownerToken))
      .send({ email, roleIds: [memberRole] })
      .expect(202);
    await relay();
    const link = sent.find(
      (m) => m.to === email && m.template === 'org-invitation',
    )?.data.link;
    const tokens: Tokens = tokensOf((await login(email)).body);
    await http()
      .post('/iam/invitations/accept')
      .set(auth(tokens.access))
      .send({ token: tokenOf(link) })
      .expect(200);
    const scoped = (await switchTo(tokens.access, orgId)).body
      .accessToken as string;
    return { access: scoped, refresh: tokens.refresh };
  }

  it('enabling mfa_required evicts members without a second factor', async () => {
    const owner = await ownerWithMfa();
    const member = await passwordOnlyMember(owner.orgId, owner.tokens.access);
    await members(member.access, owner.orgId).expect(200);

    await http()
      .patch(`/iam/orgs/${owner.orgId}/settings`)
      .set(auth(owner.tokens.access))
      .send({ mfaRequired: true })
      .expect(204);
    const t0 = Date.now();
    await relay();
    const rejected = await untilRejected(member.access, owner.orgId, 1000);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(rejected.headers['www-authenticate']).toContain('token_stale');

    const memberRefreshed = (await refresh(member.refresh)).body
      .accessToken as string;
    expect(decodeJwt(memberRefreshed)['org']).toBeUndefined();
    const denied = await switchTo(memberRefreshed, owner.orgId);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('ORG.MFA_REQUIRED');

    // the owner's org token went stale too (epoch bump), but the MFA session keeps the org
    const ownerRefreshed = (await refresh(owner.tokens.refresh)).body
      .accessToken as string;
    expect(decodeJwt(ownerRefreshed)['org']).toBe(owner.orgId);
    await members(ownerRefreshed, owner.orgId).expect(200);
    expect((await switchTo(ownerRefreshed, owner.orgId)).status).toBe(200);
    const { mfa_required: stored }: { mfa_required: boolean } = (
      await app
        .get(DataSource)
        .query('SELECT mfa_required FROM organizations WHERE id = $1', [
          owner.orgId,
        ])
    )[0];
    expect(stored).toBe(true);
  });

  it('requires org:manage', async () => {
    const owner = await ownerWithMfa();
    const member = await passwordOnlyMember(owner.orgId, owner.tokens.access);

    await http()
      .patch(`/iam/orgs/${owner.orgId}/settings`)
      .set(auth(member.access))
      .send({ mfaRequired: true })
      .expect(403);
  });

  it('rejects an unknown setting', async () => {
    const owner = await ownerWithMfa();

    await http()
      .patch(`/iam/orgs/${owner.orgId}/settings`)
      .set(auth(owner.tokens.access))
      .send({ mfaRequired: true, sso: true })
      .expect(422);
  });
});
