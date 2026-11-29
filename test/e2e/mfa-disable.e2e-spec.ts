import { setTimeout as sleep } from 'node:timers/promises';
import { OutboxRelay } from '@nestjs/outbox';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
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
import { RevocationWorkerModule } from '../../src/modules/revocation/revocation-worker.module.js';
import { SessionHttpModule } from '../../src/modules/session/session-http.module.js';
import { createTestApp } from './support/create-app.js';

const PASSWORD = 'correct-horse-battery';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.87.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
const codeAt = (secret: string, offset: number) =>
  totpCode(base32Decode(secret), totpStep(Date.now()) + offset);

describe('MFA disable (e2e)', () => {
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
  const login = (email: string) =>
    http()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .set('x-client-type', 'mobile')
      .send({ email, password: PASSWORD })
      .expect(200);
  const disable = (token: string, body: Record<string, string>) =>
    http()
      .delete('/iam/me/mfa/totp')
      .set(auth(token))
      .set('x-forwarded-for', nextIp())
      .send(body);
  const status = async (token: string) =>
    (await http().get('/iam/me/mfa').set(auth(token)).expect(200)).body;

  /** A signed-in user (token from before enrollment) with a confirmed TOTP factor. */
  async function enrolled() {
    const email = `mfad-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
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
      .send({ token: new URL(link ?? 'http://x').searchParams.get('token') })
      .expect(204);
    const token = (await login(email)).body.accessToken as string;
    const started = await http()
      .post('/iam/me/mfa/totp')
      .set(auth(token))
      .set('x-forwarded-for', nextIp())
      .expect(201);
    const confirmed = await http()
      .post('/iam/me/mfa/totp/confirm')
      .set(auth(token))
      .set('x-forwarded-for', nextIp())
      .send({ code: codeAt(started.body.secret, 0) })
      .expect(200);
    return {
      email,
      token,
      secret: started.body.secret as string,
      recoveryCodes: confirmed.body.recoveryCodes as string[],
    };
  }

  async function untilRejected(token: string, withinMs: number) {
    const start = Date.now();
    for (;;) {
      const res = await http().get('/iam/me/organizations').set(auth(token));
      if (res.status === 401) return res;
      if (Date.now() - start > withinMs)
        throw new Error(`still ${res.status} after ${withinMs}ms`);
      await sleep(50);
    }
  }

  it('disable with a code: old access token gets 401 token_stale within 1s, status becomes none, next login has no challenge', async () => {
    const user = await enrolled();

    await disable(user.token, { code: codeAt(user.secret, 1) }).expect(204);
    const t0 = Date.now();
    await relay();
    const rejected = await untilRejected(user.token, 1000);

    expect(Date.now() - t0).toBeLessThan(1000);
    expect(rejected.headers['www-authenticate']).toContain('token_stale');
    const next = await login(user.email);
    expect(next.body.mfaRequired).toBeUndefined();
    expect(await status(next.body.accessToken)).toEqual({
      totp: 'none',
      recoveryCodesRemaining: 0,
    });
  });

  it('disable with a wrong code → 401 MFA.INVALID_CODE and MFA stays enabled', async () => {
    const user = await enrolled();
    const wrong = codeAt(user.secret, 1) === '000000' ? '111111' : '000000';

    const res = await disable(user.token, { code: wrong }).expect(401);

    expect(res.body.code).toBe('MFA.INVALID_CODE');
    expect((await status(user.token)).totp).toBe('enabled');
  });

  it('disable with a recovery code works', async () => {
    const user = await enrolled();
    const [recoveryCode = ''] = user.recoveryCodes;

    await disable(user.token, { recoveryCode }).expect(204);
    const next = await login(user.email);
    expect(next.body.mfaRequired).toBeUndefined();
  });

  it('rejects a body without a step-up code', async () => {
    const user = await enrolled();

    await disable(user.token, {}).expect(422);
    expect((await status(user.token)).totp).toBe('enabled');
  });
});
