import type { NestExpressApplication } from '@nestjs/platform-express';
import { OutboxRelay } from '@nestjs/outbox';
import { decodeJwt } from 'jose';
import request from 'supertest';
import { DataSource } from 'typeorm';
import {
  EMAIL_SENDER,
  type EmailMessage,
} from '../../src/modules/identity/application/ports.js';
import { IdentityHttpModule } from '../../src/modules/identity/identity-http.module.js';
import { IdentityWorkerModule } from '../../src/modules/identity/identity-worker.module.js';
import { WriteAuditBatchUseCase } from '../../src/modules/audit/application/write-audit-batch.use-case.js';
import { AuditWorkerModule } from '../../src/modules/audit/audit-worker.module.js';
import { FederationHttpModule } from '../../src/modules/federation/federation-http.module.js';
import {
  base32Decode,
  totpCode,
  totpStep,
} from '../../src/modules/mfa/domain/totp.js';
import {
  ACCESS_TOKEN_SERVICE,
  type AccessTokenService,
} from '../../src/modules/session/application/ports.js';
import { SessionHttpModule } from '../../src/modules/session/session-http.module.js';
import {
  FAKE_GOOGLE_CLIENT,
  type FakeGoogle,
  type FakeProfile,
  startFakeGoogle,
} from '../integration/support/fake-google.js';
import { createTestApp } from './support/create-app.js';

const PASSWORD = 'correct-horse-battery';
const UA = 'e2e-browser';
const RESULT_URL = 'http://localhost:3001/auth/oidc/callback';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.89.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
const unique = (prefix: string) =>
  `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** `name=value` of one Set-Cookie entry (what a browser would send back). */
function cookieOf(res: request.Response, name: string): string | undefined {
  const header: unknown = res.headers['set-cookie'];
  const cookies = Array.isArray(header) ? header : [];
  const found = cookies.find(
    (c): c is string => typeof c === 'string' && c.startsWith(`${name}=`),
  );
  const pair = found?.split(';')[0];
  return pair === undefined || pair === `${name}=` ? undefined : pair;
}

type Started = {
  state: string;
  nonce: string;
  challenge: string;
  cookie: string;
};

describe('Google OIDC (e2e)', () => {
  let app: NestExpressApplication;
  let google: FakeGoogle;
  const sent: EmailMessage[] = [];

  beforeAll(async () => {
    google = await startFakeGoogle();
    app = await createTestApp(
      {
        APP_ROLE: 'api',
        GOOGLE_OIDC_CLIENT_ID: FAKE_GOOGLE_CLIENT.id,
        GOOGLE_OIDC_CLIENT_SECRET: FAKE_GOOGLE_CLIENT.secret,
        GOOGLE_OIDC_AUTHORIZATION_URL: `${google.url}/auth`,
        GOOGLE_OIDC_TOKEN_URL: `${google.url}/token`,
        GOOGLE_OIDC_JWKS_URL: `${google.url}/certs`,
        OIDC_RESULT_URL: RESULT_URL,
      },
      {
        imports: [
          IdentityHttpModule,
          SessionHttpModule,
          FederationHttpModule,
          IdentityWorkerModule,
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
  });

  afterAll(async () => {
    await app.close();
    await google.close();
  });

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const relay = () => app.get(OutboxRelay).runOnce();
  const codeAt = (secret: string, offset: number) =>
    totpCode(base32Decode(secret), totpStep(Date.now()) + offset);

  function startedFrom(location: string, cookie: string | undefined): Started {
    const url = new URL(location);
    expect(`${url.origin}${url.pathname}`).toBe(`${google.url}/auth`);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(cookie).toBeDefined();
    return {
      state: url.searchParams.get('state') ?? '',
      nonce: url.searchParams.get('nonce') ?? '',
      challenge: url.searchParams.get('code_challenge') ?? '',
      cookie: cookie ?? '',
    };
  }

  async function startLogin(): Promise<Started> {
    const res = await http()
      .get('/auth/oidc/google/start')
      .set('x-forwarded-for', nextIp())
      .set('user-agent', UA)
      .expect(302);
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toContain('Path=/auth/oidc');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    return startedFrom(
      res.headers['location'] ?? '',
      cookieOf(res, 'cornal_oidc'),
    );
  }

  async function callback(
    started: Started,
    profile: FakeProfile,
    { withCookie = true }: { withCookie?: boolean } = {},
  ) {
    const req = http()
      .get('/auth/oidc/google/callback')
      .query({
        state: started.state,
        code: google.mintCode({
          profile,
          nonce: started.nonce,
          codeChallenge: started.challenge,
        }),
        scope: 'openid email',
      })
      .set('x-forwarded-for', nextIp())
      .set('user-agent', UA);
    if (withCookie) req.set('cookie', started.cookie);
    const res = await req.expect(302);
    const location = new URL(res.headers['location'] ?? '');
    expect(`${location.origin}${location.pathname}`).toBe(RESULT_URL);
    return { res, location, refresh: cookieOf(res, 'cornal_rt') };
  }

  async function signIn(profile: FakeProfile) {
    return callback(await startLogin(), profile);
  }

  /** Web refresh with the cookie the callback set: proves the session and returns its claims. */
  async function accessFrom(refreshCookie: string | undefined) {
    expect(refreshCookie).toBeDefined();
    const res = await http()
      .post('/auth/refresh')
      .set('cookie', refreshCookie ?? '')
      .expect(200);
    return res.body.accessToken as string;
  }

  async function registered(verify = true): Promise<string> {
    const email = `${unique('oidc')}@test.local`;
    await http()
      .post('/auth/register')
      .set('x-forwarded-for', nextIp())
      .send({ email, password: PASSWORD })
      .expect(202);
    if (!verify) return email;
    await relay();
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
  const passwordLogin = async (email: string) =>
    (
      await http()
        .post('/auth/login')
        .set('x-forwarded-for', nextIp())
        .set('x-client-type', 'mobile')
        .send({ email, password: PASSWORD })
        .expect(200)
    ).body.accessToken as string;
  const identitiesOf = async (token: string) =>
    (await http().get('/iam/me/identities').set(auth(token)).expect(200)).body;
  const identityRows = async (subject: string) =>
    app
      .get(DataSource)
      .query('SELECT user_id FROM identities WHERE provider_subject = $1', [
        subject,
      ]);

  it('new verified Google user: signed in, social-only, the last method cannot be unlinked', async () => {
    const email = `${unique('new')}@gmail.test`;
    const { location, refresh } = await signIn({
      sub: unique('g'),
      email,
      email_verified: true,
    });

    expect(location.search).toBe('');
    const access = await accessFrom(refresh);
    expect(decodeJwt(access)['amr']).toEqual(['fed']);
    const listing = await identitiesOf(access);
    expect(listing).toMatchObject({
      hasPassword: false,
      identities: [{ provider: 'google', email }],
    });
    await relay();
    expect(sent.filter((m) => m.to === email).map((m) => m.template)).toEqual([
      'login-method-linked',
    ]);

    const denied = await http()
      .delete(`/iam/me/identities/${listing.identities[0].id}`)
      .set(auth(access))
      .expect(409);
    expect(denied.body.code).toBe('FEDERATION.LAST_LOGIN_METHOD');
  });

  it('existing identity → login', async () => {
    const profile = {
      sub: unique('g'),
      email: `${unique('again')}@gmail.test`,
      email_verified: true,
    };
    await signIn(profile);

    const second = await signIn(profile);

    const access = await accessFrom(second.refresh);
    expect(decodeJwt(access)['amr']).toEqual(['fed']);
    expect(await identityRows(profile.sub)).toHaveLength(1);
  });

  it('matching email, both verified → auto-link + notification; the password user can unlink', async () => {
    const email = await registered();
    const sub = unique('g');

    const { refresh } = await signIn({ sub, email, email_verified: true });

    const access = await accessFrom(refresh);
    const passwordToken = await passwordLogin(email);
    expect(decodeJwt(access)['sub']).toBe(decodeJwt(passwordToken)['sub']);
    await relay();
    expect(
      sent.some((m) => m.to === email && m.template === 'login-method-linked'),
    ).toBe(true);

    const listing = await identitiesOf(passwordToken);
    expect(listing.hasPassword).toBe(true);
    await http()
      .delete(`/iam/me/identities/${listing.identities[0].id}`)
      .set(auth(passwordToken))
      .expect(204);
    expect(await identityRows(sub)).toHaveLength(0);

    // account linking is audited once per change
    const writer = app.get(WriteAuditBatchUseCase);
    for (let i = 0; i < 30; i += 1) {
      await relay();
      if ((await writer.execute()).fetched === 0) break;
    }
    const audited: { action: string; n: number }[] = await app
      .get(DataSource)
      .query(
        `SELECT action, count(*)::int AS n FROM audit_logs
          WHERE subject_user_id = $1 AND action LIKE 'federation.%' GROUP BY action ORDER BY action`,
        [decodeJwt(passwordToken)['sub']],
      );
    expect(audited).toEqual([
      { action: 'federation.identity.linked', n: 1 },
      { action: 'federation.identity.unlinked', n: 1 },
    ]);
  });

  it('matching email, local unverified → ACCOUNT_EXISTS, no link', async () => {
    const email = await registered(false);
    const sub = unique('g');

    const { location, refresh } = await signIn({
      sub,
      email,
      email_verified: true,
    });

    expect(location.searchParams.get('error')).toBe(
      'FEDERATION.ACCOUNT_EXISTS',
    );
    expect(refresh).toBeUndefined();
    expect(await identityRows(sub)).toHaveLength(0);
  });

  it('matching email, Google unverified → ACCOUNT_EXISTS', async () => {
    const email = await registered();
    const sub = unique('g');

    const { location } = await signIn({ sub, email, email_verified: false });

    expect(location.searchParams.get('error')).toBe(
      'FEDERATION.ACCOUNT_EXISTS',
    );
    expect(await identityRows(sub)).toHaveLength(0);
  });

  it('MFA-enrolled user → #mfaChallenge, then /auth/mfa/verify gives amr fed+otp+mfa', async () => {
    const email = await registered();
    const token = await passwordLogin(email);
    const started = await http()
      .post('/iam/me/mfa/totp')
      .set(auth(token))
      .set('x-forwarded-for', nextIp())
      .expect(201);
    await http()
      .post('/iam/me/mfa/totp/confirm')
      .set(auth(token))
      .set('x-forwarded-for', nextIp())
      .send({ code: codeAt(started.body.secret, 0) })
      .expect(200);

    const { location, refresh } = await signIn({
      sub: unique('g'),
      email,
      email_verified: true,
    });

    expect(refresh).toBeUndefined();
    expect(location.search).toBe('');
    const fragment = new URLSearchParams(location.hash.slice(1));
    expect(fragment.get('expiresIn')).toBe('300');
    const verified = await http()
      .post('/auth/mfa/verify')
      .set('x-forwarded-for', nextIp())
      .set('user-agent', UA)
      .send({
        challengeId: fragment.get('mfaChallenge'),
        code: codeAt(started.body.secret, 1),
      })
      .expect(200);
    expect(decodeJwt(verified.body.accessToken)['amr']).toEqual([
      'fed',
      'otp',
      'mfa',
    ]);
  });

  it('rejects a callback without the binding cookie, and the state is spent', async () => {
    const started = await startLogin();
    const profile = {
      sub: unique('g'),
      email: `${unique('c')}@gmail.test`,
      email_verified: true,
    };

    const first = await callback(started, profile, { withCookie: false });
    expect(first.location.searchParams.get('error')).toBe(
      'FEDERATION.STATE_INVALID',
    );

    const retry = await callback(started, profile);
    expect(retry.location.searchParams.get('error')).toBe(
      'FEDERATION.STATE_INVALID',
    );
    expect(await identityRows(profile.sub)).toHaveLength(0);
  });

  it('replayed callback → STATE_INVALID', async () => {
    const started = await startLogin();
    const profile = {
      sub: unique('g'),
      email: `${unique('r')}@gmail.test`,
      email_verified: true,
    };
    const ok = await callback(started, profile);
    expect(ok.refresh).toBeDefined();

    const replay = await callback(started, profile);

    expect(replay.location.searchParams.get('error')).toBe(
      'FEDERATION.STATE_INVALID',
    );
  });

  it('denied consent → AUTHENTICATION_FAILED', async () => {
    const started = await startLogin();

    const res = await http()
      .get('/auth/oidc/google/callback')
      .query({ state: started.state, error: 'access_denied' })
      .set('x-forwarded-for', nextIp())
      .set('cookie', started.cookie)
      .expect(302);

    expect(
      new URL(res.headers['location'] ?? '').searchParams.get('error'),
    ).toBe('FEDERATION.AUTHENTICATION_FAILED');
  });

  it('link from settings: fresh sign-in → POST /iam/me/identities/google → ?linked=google', async () => {
    const email = await registered();
    const token = await passwordLogin(email);
    const sub = unique('g');

    const res = await http()
      .post('/iam/me/identities/google')
      .set(auth(token))
      .expect(200);
    const started = startedFrom(
      res.body.authorizationUrl,
      cookieOf(res, 'cornal_oidc'),
    );
    const { location, refresh } = await callback(started, {
      sub,
      email: `${unique('other')}@gmail.test`,
      email_verified: false,
    });

    expect(location.searchParams.get('linked')).toBe('google');
    expect(refresh).toBeUndefined();
    expect((await identitiesOf(token)).identities).toHaveLength(1);
    const again = await signIn({ sub, email_verified: false });
    const access = await accessFrom(again.refresh);
    expect(decodeJwt(access)['sub']).toBe(decodeJwt(token)['sub']);
  });

  it('link with a sign-in older than 10 minutes → 403 REAUTH_REQUIRED', async () => {
    const email = await registered();
    const claims = decodeJwt(await passwordLogin(email));
    const { token } = await app
      .get<AccessTokenService>(ACCESS_TOKEN_SERVICE)
      .issue({
        sub: String(claims.sub),
        sid: String(claims['sid']),
        uv: Number(claims['uv']),
        amr: ['pwd'],
        authTime: new Date(Date.now() - 11 * 60_000),
      });

    const res = await http()
      .post('/iam/me/identities/google')
      .set(auth(token))
      .expect(403);

    expect(res.body.code).toBe('FEDERATION.REAUTH_REQUIRED');
  });

  it('provider disabled (no client id) → start 404 PROVIDER_DISABLED', async () => {
    const disabled = await createTestApp(
      { APP_ROLE: 'login' },
      { imports: [FederationHttpModule] },
    );
    try {
      const res = await request(disabled.getHttpServer())
        .get('/auth/oidc/google/start')
        .expect(404);
      expect(res.body.code).toBe('FEDERATION.PROVIDER_DISABLED');
    } finally {
      await disabled.close();
    }
  });
});
