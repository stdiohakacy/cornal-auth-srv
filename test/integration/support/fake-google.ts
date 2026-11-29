import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose';

export const FAKE_GOOGLE_CLIENT = {
  id: 'fake-client.apps.googleusercontent.com',
  secret: 'fake-client-secret',
} as const;
export const GOOGLE_ISSUER = 'https://accounts.google.com';

export type FakeProfile = {
  readonly sub: string;
  readonly email?: string;
  /** Google sends a boolean; tests may send anything. */
  readonly email_verified?: unknown;
};

type Grant = {
  readonly claims: JWTPayload;
  readonly codeChallenge: string;
};

export type FakeGoogle = {
  /** Base URL; endpoints are `/auth`, `/token`, `/certs`. */
  readonly url: string;
  /** Issues an authorization code for `profile`, bound to the PKCE challenge of the request. */
  mintCode(input: {
    profile: FakeProfile;
    nonce: string;
    codeChallenge: string;
    /** Overrides of the id_token claims (aud, iss, exp, nonce...). */
    override?: JWTPayload;
  }): string;
  /** The next token request answers this status (e.g. 400). */
  failNextTokenRequest(status: number): void;
  readonly tokenRequests: URLSearchParams[];
  close(): Promise<void>;
};

const s256 = (verifier: string) =>
  createHash('sha256').update(verifier).digest('base64url');

/** A local stand-in for Google's token endpoint and JWKS (RS256), so the real adapter is exercised. */
export async function startFakeGoogle(): Promise<FakeGoogle> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid: 'fake-1',
    alg: 'RS256',
    use: 'sig',
  };
  const grants = new Map<string, Grant>();
  const tokenRequests: URLSearchParams[] = [];
  let failStatus: number | undefined;

  const server: Server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/certs') {
      send(200, { keys: [jwk] });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/token') {
      send(404, {});
      return;
    }
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      const form = new URLSearchParams(raw);
      tokenRequests.push(form);
      if (failStatus !== undefined) {
        const status = failStatus;
        failStatus = undefined;
        send(status, { error: 'invalid_grant' });
        return;
      }
      const grant = grants.get(form.get('code') ?? '');
      grants.delete(form.get('code') ?? '');
      if (
        grant === undefined ||
        form.get('grant_type') !== 'authorization_code' ||
        form.get('client_id') !== FAKE_GOOGLE_CLIENT.id ||
        form.get('client_secret') !== FAKE_GOOGLE_CLIENT.secret ||
        s256(form.get('code_verifier') ?? '') !== grant.codeChallenge
      ) {
        send(400, { error: 'invalid_grant' });
        return;
      }
      void new SignJWT(grant.claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'fake-1', typ: 'JWT' })
        .sign(privateKey)
        .then((idToken) =>
          send(200, {
            access_token: 'ya29.fake',
            expires_in: 3599,
            token_type: 'Bearer',
            scope: 'openid email',
            id_token: idToken,
          }),
        );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo; // listening on TCP
  const nowSeconds = () => Math.floor(Date.now() / 1000);

  return {
    url: `http://127.0.0.1:${port}`,
    tokenRequests,
    mintCode({ profile, nonce, codeChallenge, override = {} }) {
      const code = randomBytes(16).toString('base64url');
      grants.set(code, {
        codeChallenge,
        claims: {
          iss: GOOGLE_ISSUER,
          aud: FAKE_GOOGLE_CLIENT.id,
          azp: FAKE_GOOGLE_CLIENT.id,
          iat: nowSeconds(),
          exp: nowSeconds() + 3600,
          nonce,
          ...profile,
          ...override,
        },
      });
      return code;
    },
    failNextTokenRequest(status) {
      failStatus = status;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
