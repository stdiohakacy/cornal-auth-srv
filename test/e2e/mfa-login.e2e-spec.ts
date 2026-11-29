import { randomUUIDv7 } from 'node:crypto';
import { OutboxRelay } from '@nestjs/outbox';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { decodeJwt } from 'jose';
import request from 'supertest';
import { DataSource } from 'typeorm';
import {
  EMAIL_SENDER,
  type EmailMessage,
} from '../../src/modules/identity/application/ports.js';
import { IdentityWorkerModule } from '../../src/modules/identity/identity-worker.module.js';
import {
  base32Decode,
  totpCode,
  totpStep,
} from '../../src/modules/mfa/domain/totp.js';
import { MfaApiModule } from '../../src/modules/mfa/mfa-api.module.js';
import { OrganizationApiModule } from '../../src/modules/organization/organization-api.module.js';
import { createTestApp } from './support/create-app.js';

const PASSWORD = 'correct-horse-battery';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.86.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
/** Enrollment consumed the current step: logins use the next one (inside the ±1 window). */
const codeAt = (secret: string, offset: number) =>
  totpCode(base32Decode(secret), totpStep(Date.now()) + offset);

type Enrolled = {
  email: string;
  secret: string;
  recoveryCodes: string[];
  token: string;
};

describe('MFA login (e2e)', () => {
  let app: NestExpressApplication;
  const sent: EmailMessage[] = [];

  beforeAll(async () => {
    app = await createTestApp(
      { APP_ROLE: 'login' },
      {
        imports: [MfaApiModule, OrganizationApiModule, IdentityWorkerModule],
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
  const login = (email: string, mobile = true) => {
    const req = http()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .set('user-agent', 'e2e-agent');
    return (mobile ? req.set('x-client-type', 'mobile') : req).send({
      email,
      password: PASSWORD,
    });
  };
  const verify = (
    body: Record<string, string>,
    { mobile = true, agent = 'e2e-agent' } = {},
  ) => {
    const req = http()
      .post('/auth/mfa/verify')
      .set('x-forwarded-for', nextIp())
      .set('user-agent', agent);
    return (mobile ? req.set('x-client-type', 'mobile') : req).send(body);
  };

  async function registered(): Promise<string> {
    const email = `mfal-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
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
    return email;
  }
  async function enrolled(): Promise<Enrolled> {
    const email = await registered();
    const token = (await login(email).expect(200)).body.accessToken as string;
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
      secret: started.body.secret as string,
      recoveryCodes: confirmed.body.recoveryCodes as string[],
      token,
    };
  }
  const challengeFor = async (email: string, mobile = true) => {
    const res = await login(email, mobile).expect(200);
    expect(res.body).toMatchObject({ mfaRequired: true, expiresIn: 300 });
    expect(res.body.accessToken).toBeUndefined();
    return res;
  };

  it('enrolled user: login → challenge → verify → tokens with org scope', async () => {
    const user = await enrolled();
    const { body: org } = await http()
      .post('/iam/orgs')
      .set(auth(user.token))
      .send({ name: 'Acme', slug: `m-${randomUUIDv7().slice(-12)}` })
      .expect(201);
    await app
      .get(DataSource)
      .query('UPDATE organizations SET mfa_required = true WHERE id = $1', [
        org.id,
      ]);

    const challenge = await challengeFor(user.email);
    const res = await verify({
      challengeId: challenge.body.challengeId,
      code: codeAt(user.secret, 1),
    }).expect(200);

    const claims = decodeJwt(res.body.accessToken);
    expect(claims['amr']).toEqual(['pwd', 'otp', 'mfa']);
    expect(claims['org']).toBe(org.id);
    expect(res.body.refreshToken).toEqual(expect.any(String));
  });

  it('a TOTP code logs in once', async () => {
    const user = await enrolled();
    const code = codeAt(user.secret, 1);
    const first = await challengeFor(user.email);
    await verify({ challengeId: first.body.challengeId, code }).expect(200);

    const second = await challengeFor(user.email);
    const replay = await verify({
      challengeId: second.body.challengeId,
      code,
    }).expect(401);
    expect(replay.body.code).toBe('MFA.INVALID_CODE');
  });

  it('recovery code login works once', async () => {
    const user = await enrolled();
    const [recoveryCode = ''] = user.recoveryCodes;

    const first = await challengeFor(user.email);
    const ok = await verify({
      challengeId: first.body.challengeId,
      recoveryCode,
    }).expect(200);
    expect(decodeJwt(ok.body.accessToken)['amr']).toEqual(['pwd', 'mfa']);

    const second = await challengeFor(user.email);
    const reused = await verify({
      challengeId: second.body.challengeId,
      recoveryCode,
    }).expect(401);
    expect(reused.body.code).toBe('MFA.INVALID_CODE');
  });

  it('web client gets the refresh cookie only after verify', async () => {
    const user = await enrolled();

    const challenge = await challengeFor(user.email, false);
    expect(challenge.headers['set-cookie']).toBeUndefined();

    const res = await verify(
      { challengeId: challenge.body.challengeId, code: codeAt(user.secret, 1) },
      { mobile: false },
    ).expect(200);
    expect(res.body.refreshToken).toBeUndefined();
    expect(String(res.headers['set-cookie'])).toContain('cornal_rt=');
  });

  it('challenge from another user agent fails', async () => {
    const user = await enrolled();
    const challenge = await challengeFor(user.email);

    const res = await verify(
      { challengeId: challenge.body.challengeId, code: codeAt(user.secret, 1) },
      { agent: 'other-agent' },
    ).expect(401);
    expect(res.body.code).toBe('MFA.CHALLENGE_INVALID');
  });

  it('user without MFA still logs in directly', async () => {
    const email = await registered();

    const res = await login(email).expect(200);
    expect(res.body.mfaRequired).toBeUndefined();
    expect(decodeJwt(res.body.accessToken)['amr']).toEqual(['pwd']);
  });

  it('rejects a body with both or neither code fields', async () => {
    await verify({ challengeId: 'x' }).expect(422);
    await verify({
      challengeId: 'x',
      code: '123456',
      recoveryCode: 'y',
    }).expect(422);
  });
});
