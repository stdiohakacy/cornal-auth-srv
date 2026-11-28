import { randomUUIDv7 } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createTestApp } from './support/create-app.js';

const TOKEN = 'internal-token-'.padEnd(32, 'x');

describe('GET /internal/revocations (e2e)', () => {
  let app: NestExpressApplication;
  const live = randomUUIDv7();
  const expired = randomUUIDv7();

  beforeAll(async () => {
    app = await createTestApp({ APP_ROLE: 'api', INTERNAL_API_TOKEN: TOKEN });
    const db = app.get(DataSource);
    await db.query(
      `INSERT INTO revocation_events (kind, subject_id, min_version, reason, expires_at)
       VALUES ('membership', $1, 4, 'member_changed', now() + interval '10 minutes'),
              ('session', $2, NULL, 'logout', now() - interval '1 second')`,
      [live, expired],
    );
  });

  afterAll(async () => {
    await app.close();
  });

  const snapshot = () =>
    request(app.getHttpServer()).get('/internal/revocations?snapshot=1');

  it('returns only live entries', async () => {
    const res = await snapshot().set('x-internal-token', TOKEN).expect(200);

    const subjects = res.body.entries.map(
      (entry: { subjectId: string }) => entry.subjectId,
    );
    expect(subjects).toContain(live);
    expect(subjects).not.toContain(expired);
    expect(
      res.body.entries.find(
        (entry: { subjectId: string }) => entry.subjectId === live,
      ),
    ).toMatchObject({ kind: 'membership', minVersion: 4 });
    expect(new Date(res.body.generatedAt).toISOString()).toBe(
      res.body.generatedAt,
    );
  });

  it('rejects a missing or wrong token with 403', async () => {
    await snapshot().expect(403);
    await snapshot().set('x-internal-token', `${TOKEN}-wrong`).expect(403);
  });

  it('requires snapshot=1', async () => {
    await request(app.getHttpServer())
      .get('/internal/revocations')
      .set('x-internal-token', TOKEN)
      .expect(422);
  });
});

describe('GET /internal/revocations without INTERNAL_API_TOKEN (e2e)', () => {
  it('rejects every request', async () => {
    const app = await createTestApp({ APP_ROLE: 'api' });
    try {
      await request(app.getHttpServer())
        .get('/internal/revocations?snapshot=1')
        .set('x-internal-token', TOKEN)
        .expect(403);
    } finally {
      await app.close();
    }
  });
});
