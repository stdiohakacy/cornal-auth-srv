import { GoogleOidcProvider } from '../../src/modules/federation/infrastructure/google-oidc-provider.js';
import { nodeOidcSecrets } from '../../src/modules/federation/infrastructure/pkce.js';
import { FederatedAuthenticationFailedError } from '../../src/modules/federation/domain/federation.errors.js';
import {
  FAKE_GOOGLE_CLIENT,
  type FakeGoogle,
  startFakeGoogle,
} from './support/fake-google.js';

const REDIRECT = 'http://localhost:3000/auth/oidc/google/callback';

describe('GoogleOidcProvider (integration, fake Google)', () => {
  let google: FakeGoogle;
  let provider: GoogleOidcProvider;

  beforeAll(async () => {
    google = await startFakeGoogle();
    provider = new GoogleOidcProvider({
      clientId: FAKE_GOOGLE_CLIENT.id,
      clientSecret: FAKE_GOOGLE_CLIENT.secret,
      redirectUri: REDIRECT,
      authorizationUrl: `${google.url}/auth`,
      tokenUrl: `${google.url}/token`,
      jwksUrl: `${google.url}/certs`,
    });
  });

  afterAll(async () => {
    await google.close();
  });

  const exchange = (
    profile: { sub: string; email?: string; email_verified?: unknown },
    override = {},
    nonce = 'nonce-1',
  ) => {
    const codeVerifier = nodeOidcSecrets.random();
    const code = google.mintCode({
      profile,
      nonce: 'nonce-1',
      codeChallenge: nodeOidcSecrets.challengeOf(codeVerifier),
      override,
    });
    return provider.exchange({ code, codeVerifier, nonce });
  };
  const expectFailed = async (result: ReturnType<typeof exchange>) => {
    const settled = await result;
    expect(settled.ok).toBe(false);
    if (settled.ok) return;
    expect(settled.error).toBeInstanceOf(FederatedAuthenticationFailedError);
  };

  it('authorizationUrl carries the S256 challenge, state, nonce and scope', () => {
    const url = new URL(
      provider.authorizationUrl({
        state: 's-1',
        nonce: 'n-1',
        codeChallenge: 'c-1',
      }),
    );

    expect(`${url.origin}${url.pathname}`).toBe(`${google.url}/auth`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: FAKE_GOOGLE_CLIENT.id,
      redirect_uri: REDIRECT,
      scope: 'openid email',
      state: 's-1',
      nonce: 'n-1',
      code_challenge: 'c-1',
      code_challenge_method: 'S256',
    });
  });

  it('a valid code yields the profile', async () => {
    const result = await exchange({
      sub: 'g-1',
      email: 'A@Example.com',
      email_verified: true,
    });

    expect(result).toEqual({
      ok: true,
      value: { subject: 'g-1', email: 'A@Example.com', emailVerified: true },
    });
    expect(google.tokenRequests.at(-1)?.get('redirect_uri')).toBe(REDIRECT);
  });

  it('email_verified other than true is false; no email is null', async () => {
    expect(
      await exchange({ sub: 'g-2', email: 'a@b.co', email_verified: 'true' }),
    ).toMatchObject({ ok: true, value: { emailVerified: false } });
    expect(await exchange({ sub: 'g-3' })).toMatchObject({
      ok: true,
      value: { email: null, emailVerified: false },
    });
  });

  it('rejects a wrong audience', () =>
    expectFailed(exchange({ sub: 'g' }, { aud: 'someone-else' })));

  it('rejects a wrong issuer', () =>
    expectFailed(exchange({ sub: 'g' }, { iss: 'https://evil.example' })));

  it('rejects a wrong nonce', () =>
    expectFailed(exchange({ sub: 'g' }, {}, 'other-nonce')));

  it('rejects an expired token', () =>
    expectFailed(
      exchange(
        { sub: 'g' },
        {
          iat: Math.floor(Date.now() / 1000) - 7200,
          exp: Math.floor(Date.now() / 1000) - 3600,
        },
      ),
    ));

  it('rejects a token endpoint error', () => {
    google.failNextTokenRequest(400);
    return expectFailed(exchange({ sub: 'g' }));
  });

  it('rejects a code whose PKCE verifier does not match', async () => {
    const code = google.mintCode({
      profile: { sub: 'g' },
      nonce: 'nonce-1',
      codeChallenge: nodeOidcSecrets.challengeOf('the-real-verifier'),
    });

    await expectFailed(
      provider.exchange({ code, codeVerifier: 'another', nonce: 'nonce-1' }),
    );
  });
});
