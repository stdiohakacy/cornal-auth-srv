import { randomUUIDv7 } from 'node:crypto';
import { jetstreamManager } from '@nats-io/jetstream';
import { OutboxRelay } from '@nestjs/outbox';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { decodeJwt } from 'jose';
import request from 'supertest';
import { WriteAuditBatchUseCase } from '../../src/modules/audit/application/write-audit-batch.use-case.js';
import { AuditWorkerModule } from '../../src/modules/audit/audit-worker.module.js';
import {
  EMAIL_SENDER,
  type EmailMessage,
} from '../../src/modules/identity/application/ports.js';
import { IdentityHttpModule } from '../../src/modules/identity/identity-http.module.js';
import { IdentityWorkerModule } from '../../src/modules/identity/identity-worker.module.js';
import { OrganizationWorkerModule } from '../../src/modules/organization/organization-worker.module.js';
import { RevocationWorkerModule } from '../../src/modules/revocation/revocation-worker.module.js';
import { SessionHttpModule } from '../../src/modules/session/session-http.module.js';
import { NatsClient } from '../../src/shared/infrastructure/nats/nats-client.js';
import { createTestApp } from './support/create-app.js';

const PASSWORD = 'correct-horse-battery';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.91.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};

type Owner = {
  email: string;
  userId: string;
  orgId: string;
  access: string;
  refresh: string;
};

describe('GET /iam/orgs/:orgId/audit (e2e)', () => {
  let app: NestExpressApplication;
  const sent: EmailMessage[] = [];
  let owner: Owner;

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const relay = () => app.get(OutboxRelay).runOnce();
  const tokenOf = (link: string | undefined) =>
    new URL(link ?? 'http://x').searchParams.get('token');
  const audit = (orgId: string, token: string, query = {}) =>
    http().get(`/iam/orgs/${orgId}/audit`).query(query).set(auth(token));

  async function flushAudit(): Promise<void> {
    const writer = app.get(WriteAuditBatchUseCase);
    for (let i = 0; i < 30; i += 1) {
      await relay();
      if ((await writer.execute()).fetched === 0) return;
    }
  }
  async function registered(prefix: string): Promise<string> {
    const email = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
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
  async function login(email: string) {
    const res = await http()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .set('x-client-type', 'mobile')
      .send({ email, password: PASSWORD })
      .expect(200);
    return {
      access: res.body.accessToken as string,
      refresh: res.body.refreshToken as string,
    };
  }
  const switchTo = async (token: string, orgId: string) =>
    (
      await http()
        .post('/auth/session/organization')
        .set(auth(token))
        .send({ orgId })
        .expect(200)
    ).body.accessToken as string;
  async function ownerWithOrg(): Promise<Owner> {
    const email = await registered('oa-owner');
    const tokens = await login(email);
    const { body: org } = await http()
      .post('/iam/orgs')
      .set(auth(tokens.access))
      .send({ name: 'Audit', slug: `oa-${randomUUIDv7().slice(-12)}` })
      .expect(201);
    return {
      email,
      userId: String(decodeJwt(tokens.access).sub),
      orgId: org.id as string,
      access: await switchTo(tokens.access, org.id),
      refresh: tokens.refresh,
    };
  }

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
          AuditWorkerModule,
        ],
        providers: [
          {
            token: EMAIL_SENDER,
            value: { send: async (m: EmailMessage) => void sent.push(m) },
          },
        ],
      },
    );
    const nats = app.get(NatsClient);
    await nats.ensureStream();
    await (
      await jetstreamManager(await nats.connection())
    ).streams.purge(nats.streamName);

    owner = await ownerWithOrg();
    // an org-less row for the owner: must never show up in the org log
    await http()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .send({ email: owner.email, password: 'wrong-password-123' })
      .expect(401);
    const { body: role } = await http()
      .post(`/iam/orgs/${owner.orgId}/roles`)
      .set(auth(owner.access))
      .send({ key: 'readers', name: 'Readers', permissions: ['org:read'] })
      .expect(201);
    await http()
      .patch(`/iam/orgs/${owner.orgId}/roles/${role.id}`)
      .set(auth(owner.access))
      .send({ permissions: ['org:read', 'member:read'] })
      .expect(200);
    // the permission change bumped the org epoch: take a fresh org-scoped token
    const refreshed = await http()
      .post('/auth/refresh')
      .set('x-client-type', 'mobile')
      .send({ refreshToken: owner.refresh })
      .expect(200);
    owner = {
      ...owner,
      access: refreshed.body.accessToken as string,
      refresh: refreshed.body.refreshToken as string,
    };
    await http()
      .delete(`/iam/orgs/${owner.orgId}/roles/${role.id}`)
      .set(auth(owner.access))
      .expect(204);
    await flushAudit();
  });

  afterAll(async () => {
    await app.close();
  });

  it('owner reads the org log newest first, two per page, with a working cursor', async () => {
    const first = await audit(owner.orgId, owner.access, { limit: 2 }).expect(
      200,
    );
    expect(first.body.entries).toHaveLength(2);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await audit(owner.orgId, owner.access, {
      limit: 2,
      cursor: first.body.nextCursor,
    }).expect(200);

    const entries = [...first.body.entries, ...second.body.entries];
    expect(second.body.nextCursor).toBeNull();
    expect(entries.map((e: { action: string }) => e.action)).toEqual([
      'organization.role_deleted',
      'organization.role_updated',
      'organization.role_created',
      'organization.member_added',
    ]);
    expect(entries[0]).toMatchObject({
      actorUserId: owner.userId,
      outcome: 'success',
      occurredAt: expect.stringMatching(/Z$/),
    });
    expect(entries[0].ip).toEqual(expect.any(String));
  });

  it('org-less rows (the owner’s failed login) are not listed', async () => {
    const res = await audit(owner.orgId, owner.access).expect(200);

    expect(
      res.body.entries.some(
        (e: { action: string }) => e.action === 'session.login_failed',
      ),
    ).toBe(false);
  });

  it('a member without audit:read → 403 ACCESS.FORBIDDEN', async () => {
    const { body } = await http()
      .get(`/iam/orgs/${owner.orgId}/roles`)
      .set(auth(owner.access))
      .expect(200);
    const memberRole =
      (body.roles as { id: string; key: string }[]).find(
        (r) => r.key === 'member',
      )?.id ?? '';
    const email = await registered('oa-member');
    await http()
      .post(`/iam/orgs/${owner.orgId}/invitations`)
      .set(auth(owner.access))
      .send({ email, roleIds: [memberRole] })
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
    const scoped = await switchTo(tokens.access, owner.orgId);

    const res = await audit(owner.orgId, scoped).expect(403);

    expect(res.body.code).toBe('ACCESS.FORBIDDEN');
  });

  it('a token for another org → 403 ACCESS.ORG_MISMATCH', async () => {
    const other = await ownerWithOrg();

    const res = await audit(owner.orgId, other.access).expect(403);

    expect(res.body.code).toBe('ACCESS.ORG_MISMATCH');
  });

  it('bad cursor → 400 AUDIT.INVALID_CURSOR', async () => {
    const res = await audit(owner.orgId, owner.access, {
      cursor: 'bm90LWpzb24',
    }).expect(400);

    expect(res.body.code).toBe('AUDIT.INVALID_CURSOR');
  });

  it('limit 0 or 101 → 422', async () => {
    await audit(owner.orgId, owner.access, { limit: 0 }).expect(422);
    await audit(owner.orgId, owner.access, { limit: 101 }).expect(422);
  });
});
