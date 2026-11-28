import type { NestExpressApplication } from '@nestjs/platform-express';
import { OutboxRelay } from '@nestjs/outbox';
import request from 'supertest';
import {
  base32Decode,
  totpCode,
  totpStep,
} from '../../src/modules/mfa/domain/totp.js';
import {
  EMAIL_SENDER,
  type EmailMessage,
} from '../../src/modules/identity/application/ports.js';
import { IdentityHttpModule } from '../../src/modules/identity/identity-http.module.js';
import { IdentityWorkerModule } from '../../src/modules/identity/identity-worker.module.js';
import { SessionHttpModule } from '../../src/modules/session/session-http.module.js';
import { createTestApp } from './support/create-app.js';

const PASSWORD = 'correct-horse-battery';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.85.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
const codeFor = (secret: string, offsetSteps = 0) =>
  totpCode(base32Decode(secret), totpStep(Date.now()) + offsetSteps);

describe('MFA enrollment (e2e)', () => {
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

  async function signedIn(): Promise<{ email: string; token: string }> {
    const email = `mfa-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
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
    const res = await http()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .set('x-client-type', 'mobile')
      .send({ email, password: PASSWORD })
      .expect(200);
    return { email, token: res.body.accessToken as string };
  }
  const enroll = (token: string) =>
    http()
      .post('/iam/me/mfa/totp')
      .set(auth(token))
      .set('x-forwarded-for', nextIp());
  const confirm = (token: string, code: string) =>
    http()
      .post('/iam/me/mfa/totp/confirm')
      .set(auth(token))
      .set('x-forwarded-for', nextIp())
      .send({ code });
  const status = (token: string) =>
    http().get('/iam/me/mfa').set(auth(token)).expect(200);

  it('enrolls, confirms and reports status', async () => {
    const { email, token } = await signedIn();
    expect((await status(token)).body).toEqual({
      totp: 'none',
      recoveryCodesRemaining: 0,
    });

    const started = await enroll(token).expect(201);
    expect(started.body.otpauthUri).toBe(
      `otpauth://totp/Cornal:${encodeURIComponent(email)}?secret=${started.body.secret}&issuer=Cornal&algorithm=SHA1&digits=6&period=30`,
    );
    expect((await status(token)).body.totp).toBe('pending');

    const confirmed = await confirm(token, codeFor(started.body.secret)).expect(
      200,
    );
    expect(confirmed.body.recoveryCodes).toHaveLength(10);
    expect((await status(token)).body).toEqual({
      totp: 'enabled',
      recoveryCodesRemaining: 10,
    });
  });

  it('restarting enrollment invalidates the previous secret', async () => {
    const { token } = await signedIn();
    const first = await enroll(token).expect(201);
    const second = await enroll(token).expect(201);
    expect(second.body.secret).not.toBe(first.body.secret);

    const res = await confirm(token, codeFor(first.body.secret));
    if (codeFor(first.body.secret) !== codeFor(second.body.secret)) {
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('MFA.INVALID_CODE');
    }
    await confirm(token, codeFor(second.body.secret)).expect(200);
  });

  it('refuses a second enrollment once enabled', async () => {
    const { token } = await signedIn();
    const started = await enroll(token).expect(201);
    await confirm(token, codeFor(started.body.secret)).expect(200);

    const again = await enroll(token).expect(409);
    expect(again.body.code).toBe('MFA.ALREADY_ENROLLED');
  });

  it('rejects a malformed code before touching the factor', async () => {
    const { token } = await signedIn();
    await enroll(token).expect(201);

    await confirm(token, '12ab56').expect(422);
  });

  it('requires an access token', async () => {
    await http().get('/iam/me/mfa').expect(401);
    await http().post('/iam/me/mfa/totp').expect(401);
  });
});
