import { randomUUIDv7 } from 'node:crypto';
import { jetstreamManager } from '@nats-io/jetstream';
import { OutboxRelay } from '@nestjs/outbox';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { decodeJwt } from 'jose';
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
import {
  base32Decode,
  totpCode,
  totpStep,
} from '../../src/modules/mfa/domain/totp.js';
import { OrganizationWorkerModule } from '../../src/modules/organization/organization-worker.module.js';
import { RevocationWorkerModule } from '../../src/modules/revocation/revocation-worker.module.js';
import { SessionHttpModule } from '../../src/modules/session/session-http.module.js';
import { CLOCK, type Clock } from '../../src/shared/application/ports.js';
import { NatsClient } from '../../src/shared/infrastructure/nats/nats-client.js';
import { createTestApp } from './support/create-app.js';

const PASSWORD = 'correct-horse-battery';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.90.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
/** Wall clock with a movable offset, to step past the 10 s refresh grace window. */
const clock: Clock & { offsetMs: number } = {
  offsetMs: 0,
  now() {
    return new Date(Date.now() + this.offsetMs);
  },
};
const codeAt = (secret: string, offset: number) =>
  totpCode(base32Decode(secret), totpStep(Date.now()) + offset);

describe('audit trail (e2e)', () => {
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
          AuditWorkerModule,
        ],
        providers: [
          { token: CLOCK, value: clock },
          {
            token: EMAIL_SENDER,
            value: { send: async (m: EmailMessage) => void sent.push(m) },
          },
        ],
      },
    );
    // start from an empty stream: earlier runs may have left messages for other databases
    const nats = app.get(NatsClient);
    await nats.ensureStream();
    await (
      await jetstreamManager(await nats.connection())
    ).streams.purge(nats.streamName);
  });

  afterAll(async () => {
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const relay = () => app.get(OutboxRelay).runOnce();
  const tokenOf = (link: string | undefined) =>
    new URL(link ?? 'http://x').searchParams.get('token');

  /** Outbox → NATS → audit_logs, until both are idle. */
  async function flushAudit(): Promise<void> {
    const writer = app.get(WriteAuditBatchUseCase);
    for (let i = 0; i < 30; i += 1) {
      await relay();
      const { fetched } = await writer.execute();
      if (fetched === 0) {
        await relay();
        if ((await writer.execute()).fetched === 0) return;
      }
    }
    throw new Error('audit pipeline did not settle');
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
  const login = async (email: string, password = PASSWORD) => {
    const res = await http()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .set('x-client-type', 'mobile')
      .send({ email, password })
      .expect(200);
    return {
      access: res.body.accessToken as string,
      refresh: res.body.refreshToken as string,
    };
  };
  const refresh = (refreshToken: string) =>
    http()
      .post('/auth/refresh')
      .set('x-client-type', 'mobile')
      .send({ refreshToken });

  it('every sensitive event produces exactly one audit row, even when the pipeline runs twice', async () => {
    const ownerEmail = await registered('aud-owner');
    const memberEmail = await registered('aud-member');

    // login failure, then success
    await http()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .send({ email: ownerEmail, password: 'wrong-password-123' })
      .expect(401);
    let owner = await login(ownerEmail);
    const ownerId = String(decodeJwt(owner.access).sub);

    // organization, owner membership, invitation → member_added
    const { body: org } = await http()
      .post('/iam/orgs')
      .set(auth(owner.access))
      .send({ name: 'Audit Co', slug: `a-${randomUUIDv7().slice(-12)}` })
      .expect(201);
    const orgId = org.id as string;
    const switched = await http()
      .post('/auth/session/organization')
      .set(auth(owner.access))
      .send({ orgId })
      .expect(200);
    owner = { ...owner, access: switched.body.accessToken as string };
    const scopedFresh = async () => {
      const res = await refresh(owner.refresh).expect(200);
      owner = {
        access: res.body.accessToken as string,
        refresh: res.body.refreshToken as string,
      };
    };
    const { body: roleList } = await http()
      .get(`/iam/orgs/${orgId}/roles`)
      .set(auth(owner.access))
      .expect(200);
    const memberRole =
      (roleList.roles as { id: string; key: string }[]).find(
        (r) => r.key === 'member',
      )?.id ?? '';
    await http()
      .post(`/iam/orgs/${orgId}/invitations`)
      .set(auth(owner.access))
      .send({ email: memberEmail, roleIds: [memberRole] })
      .expect(202);
    await relay();
    const invite = sent.find(
      (m) => m.to === memberEmail && m.template === 'org-invitation',
    )?.data.link;
    const member = await login(memberEmail);
    const memberId = String(decodeJwt(member.access).sub);
    await http()
      .post('/iam/invitations/accept')
      .set(auth(member.access))
      .send({ token: tokenOf(invite) })
      .expect(200);
    const [{ id: membershipId }]: [{ id: string }] = await app
      .get(DataSource)
      .query('SELECT id FROM memberships WHERE org_id = $1 AND user_id = $2', [
        orgId,
        memberId,
      ]);

    // custom role lifecycle and membership changes
    const { body: role } = await http()
      .post(`/iam/orgs/${orgId}/roles`)
      .set(auth(owner.access))
      .send({ key: 'auditors', name: 'Auditors', permissions: ['org:read'] })
      .expect(201);
    await http()
      .patch(`/iam/orgs/${orgId}/roles/${role.id}`)
      .set(auth(owner.access))
      .send({ name: 'Auditors 2', permissions: ['org:read', 'member:read'] })
      .expect(200);
    await scopedFresh(); // the permission change bumped the org epoch
    const member$ = `/iam/orgs/${orgId}/members/${membershipId}`;
    await http()
      .patch(member$)
      .set(auth(owner.access))
      .send({ roleIds: [role.id] })
      .expect(204);
    await http()
      .patch(member$)
      .set(auth(owner.access))
      .send({ status: 'suspended' })
      .expect(204);
    await http()
      .patch(member$)
      .set(auth(owner.access))
      .send({ status: 'active' })
      .expect(204);
    await http().delete(member$).set(auth(owner.access)).expect(204);
    await http()
      .delete(`/iam/orgs/${orgId}/roles/${role.id}`)
      .set(auth(owner.access))
      .expect(204);
    await http()
      .patch(`/iam/orgs/${orgId}/settings`)
      .set(auth(owner.access))
      .send({ mfaRequired: true })
      .expect(204);

    // MFA on and off
    const mfaToken = (await login(ownerEmail)).access;
    const started = await http()
      .post('/iam/me/mfa/totp')
      .set(auth(mfaToken))
      .set('x-forwarded-for', nextIp())
      .expect(201);
    await http()
      .post('/iam/me/mfa/totp/confirm')
      .set(auth(mfaToken))
      .set('x-forwarded-for', nextIp())
      .send({ code: codeAt(started.body.secret, 0) })
      .expect(200);
    await http()
      .delete('/iam/me/mfa/totp')
      .set(auth(mfaToken))
      .set('x-forwarded-for', nextIp())
      .send({ code: codeAt(started.body.secret, 1) })
      .expect(204);

    // refresh-token reuse (outside the 10 s grace window)
    const stolen = (await login(ownerEmail)).refresh;
    await refresh(stolen).expect(200);
    clock.offsetMs = 11_000;
    await refresh(stolen).expect(401);
    clock.offsetMs = 0;

    // password change (revokes every session)
    const last = await login(ownerEmail);
    await http()
      .post('/iam/me/password')
      .set(auth(last.access))
      .send({
        currentPassword: PASSWORD,
        newPassword: 'battery-staple-horse-2',
      })
      .expect(204);

    await flushAudit();
    const db = app.get(DataSource);
    const counts = async () =>
      Object.fromEntries(
        (
          (await db.query(
            `SELECT action || ':' || coalesce(subject_user_id::text, '-') AS k, count(*)::int AS n
               FROM audit_logs
              WHERE subject_user_id = ANY($1) OR org_id = $2
              GROUP BY 1`,
            [[ownerId, memberId], orgId],
          )) as { k: string; n: number }[]
        ).map((r) => [r.k, r.n]),
      );
    const sessionsOf = async (userId: string) =>
      (
        (await db.query(
          `SELECT count(*)::int AS started,
                  count(*) FILTER (WHERE revoked_at IS NOT NULL)::int AS revoked
             FROM sessions WHERE user_id = $1`,
          [userId],
        )) as { started: number; revoked: number }[]
      )[0];
    const ownerSessions = await sessionsOf(ownerId);
    const expected = {
      [`session.login_failed:${ownerId}`]: 1,
      [`session.started:${ownerId}`]: ownerSessions?.started,
      [`session.revoked:${ownerId}`]: ownerSessions?.revoked,
      [`session.refresh_reuse_detected:${ownerId}`]: 1,
      [`session.started:${memberId}`]: 1,
      [`organization.member_added:${ownerId}`]: 1,
      [`organization.member_added:${memberId}`]: 1,
      [`organization.member_roles_changed:${memberId}`]: 1,
      [`organization.member_suspended:${memberId}`]: 1,
      [`organization.member_reactivated:${memberId}`]: 1,
      [`organization.member_removed:${memberId}`]: 1,
      'organization.role_created:-': 1,
      'organization.role_updated:-': 1,
      'organization.role_deleted:-': 1,
      'organization.settings_changed:-': 1,
      [`mfa.totp.enrolled:${ownerId}`]: 1,
      [`mfa.totp.disabled:${ownerId}`]: 1,
      [`identity.user.password_changed:${ownerId}`]: 1,
    };

    const first = await counts();
    expect(first).toEqual(expected);

    // details: request metadata and the actor come from the outbox headers
    const [failed] = await db.query(
      `SELECT outcome, ip FROM audit_logs WHERE action = 'session.login_failed' AND subject_user_id = $1`,
      [ownerId],
    );
    expect(failed).toMatchObject({ outcome: 'failure' });
    expect(failed.ip).toMatch(/^100\.90\./);
    const [created] = await db.query(
      `SELECT actor_user_id, org_id FROM audit_logs WHERE action = 'organization.role_created' AND org_id = $1`,
      [orgId],
    );
    expect(created).toEqual({ actor_user_id: ownerId, org_id: orgId });

    // the pipeline runs again: nothing new
    await flushAudit();
    expect(await counts()).toEqual(first);
  });
});
