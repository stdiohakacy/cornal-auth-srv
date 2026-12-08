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
import { SessionHttpModule } from '../../src/modules/session/session-http.module.js';
import { runRevocation } from '../../src/ops/run-revocation.js';
import { createTestApp } from './support/create-app.js';

const PASSWORD = 'correct-horse-battery';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.95.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};

describe('pnpm ops:revoke (e2e)', () => {
  let app: NestExpressApplication;
  const sent: EmailMessage[] = [];
  const startedAt = Date.now();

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
    // --all-sessions revokes every session in the shared e2e database: drop the outbox rows it
    // wrote (nobody relays them here), or the next files' relay batches start behind them
    await db().query(
      'DELETE FROM nest_outbox.messages WHERE created_at >= $1',
      [startedAt],
    );
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const db = () => app.get(DataSource);
  async function signedIn() {
    const email = `ops-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
    await http()
      .post('/auth/register')
      .set('x-forwarded-for', nextIp())
      .send({ email, password: PASSWORD })
      .expect(202);
    await app.get(OutboxRelay).runOnce();
    const link = sent.find(
      (m) => m.to === email && m.template === 'verify-email',
    )?.data.link;
    await http()
      .post('/auth/verify-email')
      .set('x-forwarded-for', nextIp())
      .send({ token: new URL(link ?? 'http://x').searchParams.get('token') })
      .expect(204);
    const login = () =>
      http()
        .post('/auth/login')
        .set('x-forwarded-for', nextIp())
        .set('x-client-type', 'mobile')
        .send({ email, password: PASSWORD })
        .expect(200);
    const first = (await login()).body.accessToken as string;
    await login();
    return { userId: String(decodeJwt(first).sub), token: first };
  }
  const liveSessions = async (userId: string) =>
    (
      (await db().query(
        `SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId],
      )) as { n: number }[]
    )[0]?.n;

  it('--user revokes every session and bumps token_version; --dry-run changes nothing', async () => {
    const { userId } = await signedIn();

    expect(
      await runRevocation(app, { mode: 'user', id: userId, dryRun: true }),
    ).toEqual({ sessions: 2, users: 1, orgs: 0, dryRun: true });
    expect(await liveSessions(userId)).toBe(2);

    expect(
      await runRevocation(app, { mode: 'user', id: userId, dryRun: false }),
    ).toEqual({ sessions: 2, users: 1, orgs: 0, dryRun: false });
    expect(await liveSessions(userId)).toBe(0);
    const [{ token_version: version }]: [{ token_version: number }] =
      await db().query('SELECT token_version FROM users WHERE id = $1', [
        userId,
      ]);
    expect(version).toBe(1);
    // the fleet's workers fan these out to every agent (gateway suite covers the < 5 s path)
    const kinds: { kind: string }[] = await db().query(
      `SELECT DISTINCT kind FROM revocation_events WHERE subject_id = $1::uuid OR subject_id IN (SELECT id FROM sessions WHERE user_id = $1::uuid) ORDER BY kind`,
      [userId],
    );
    expect(kinds.map((k) => k.kind)).toEqual(['session', 'user']);
  });

  it('--org bumps the epoch and writes an org revocation', async () => {
    const { token } = await signedIn();
    const { body: org } = await http()
      .post('/iam/orgs')
      .set('authorization', `Bearer ${token}`)
      .send({ name: 'Ops', slug: `ops-${Date.now().toString(36)}` })
      .expect(201);
    const epoch = async () =>
      (
        (await db().query(
          'SELECT authz_epoch FROM organizations WHERE id = $1',
          [org.id],
        )) as { authz_epoch: number }[]
      )[0]?.authz_epoch;
    const before = await epoch();

    expect(
      await runRevocation(app, { mode: 'org', id: org.id, dryRun: false }),
    ).toEqual({ sessions: 0, users: 0, orgs: 1, dryRun: false });
    expect(await epoch()).toBe((before ?? 0) + 1);
    const [{ n }]: [{ n: number }] = await db().query(
      `SELECT count(*)::int AS n FROM revocation_events WHERE kind = 'org' AND subject_id = $1`,
      [org.id],
    );
    expect(n).toBeGreaterThan(0);
  });

  it('--all-sessions revokes every live session once; a rerun finds none', async () => {
    const a = await signedIn();
    const b = await signedIn();

    const first = await runRevocation(app, {
      mode: 'all-sessions',
      dryRun: false,
    });

    expect(first.sessions).toBeGreaterThanOrEqual(4);
    expect(await liveSessions(a.userId)).toBe(0);
    expect(await liveSessions(b.userId)).toBe(0);
    expect(
      await runRevocation(app, { mode: 'all-sessions', dryRun: false }),
    ).toEqual({ sessions: 0, users: 0, orgs: 0, dryRun: false });
  });
});
