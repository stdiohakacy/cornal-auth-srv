import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { FederationHttpModule } from '../../src/modules/federation/federation-http.module.js';
import { createTestApp } from './support/create-app.js';

/** SD§1.3 "Redis down": flows whose state only lives in Redis answer 503, never 500. */
describe('Redis outage (e2e)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await createTestApp(
      {
        APP_ROLE: 'login',
        REDIS_URL: 'redis://127.0.0.1:1/0',
        GOOGLE_OIDC_CLIENT_ID: 'client.apps.googleusercontent.com',
        GOOGLE_OIDC_CLIENT_SECRET: 'secret',
      },
      { imports: [FederationHttpModule] },
    );
  });

  afterAll(async () => {
    await app.close();
  });

  const http = () => request(app.getHttpServer());

  it('POST /auth/mfa/verify → 503 with Retry-After', async () => {
    const res = await http()
      .post('/auth/mfa/verify')
      .send({ challengeId: 'any-challenge', code: '123456' })
      .expect(503);

    expect(res.headers['retry-after']).toBe('1');
    expect(res.body.code).toBe('COMMON.SERVICE_UNAVAILABLE');
  });

  it('GET /auth/oidc/google/start → 503 with Retry-After', async () => {
    const res = await http().get('/auth/oidc/google/start').expect(503);

    expect(res.headers['retry-after']).toBe('1');
  });
});
