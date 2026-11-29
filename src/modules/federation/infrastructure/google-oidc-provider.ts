import { timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { DomainError } from '#src/shared/domain/domain-error.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import { seconds } from '#src/shared/domain/duration.js';
import type { ExternalProfile, OidcProvider } from '../application/ports.js';
import { FederatedAuthenticationFailedError } from '../domain/federation.errors.js';

/** Google documents both spellings of its issuer. */
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const TOKEN_TIMEOUT_MS = seconds(5);

export type GoogleOidcSettings = {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
  readonly authorizationUrl: string;
  readonly tokenUrl: string;
  readonly jwksUrl: string;
};

const sameString = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * Authorization Code + PKCE against Google (SD§3.5). The id_token comes straight from the token
 * endpoint over TLS, and is still verified: signature (remote JWKS, cached by jose), iss, aud, exp,
 * nonce. Tokens are never logged.
 */
export class GoogleOidcProvider implements OidcProvider {
  readonly enabled = true;
  readonly #jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(
    private readonly settings: GoogleOidcSettings,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.#jwks = createRemoteJWKSet(new URL(settings.jwksUrl));
  }

  authorizationUrl(input: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }): string {
    const url = new URL(this.settings.authorizationUrl);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.settings.clientId,
      redirect_uri: this.settings.redirectUri,
      scope: 'openid email',
      state: input.state,
      nonce: input.nonce,
      code_challenge: input.codeChallenge,
      code_challenge_method: 'S256',
    }).toString();
    return url.toString();
  }

  async exchange(input: {
    code: string;
    codeVerifier: string;
    nonce: string;
  }): Promise<Result<ExternalProfile, DomainError>> {
    try {
      const idToken = await this.#redeem(input.code, input.codeVerifier);
      if (idToken === undefined)
        return err(new FederatedAuthenticationFailedError());
      const { payload } = await jwtVerify(idToken, this.#jwks, {
        issuer: GOOGLE_ISSUERS,
        audience: this.settings.clientId,
        algorithms: ['RS256'],
      });
      if (
        typeof payload.nonce !== 'string' ||
        !sameString(payload.nonce, input.nonce) ||
        typeof payload.sub !== 'string' ||
        payload.sub === ''
      )
        return err(new FederatedAuthenticationFailedError());
      return ok({
        subject: payload.sub,
        email: typeof payload['email'] === 'string' ? payload['email'] : null,
        emailVerified: payload['email_verified'] === true,
      });
    } catch {
      // network, timeout, bad signature, expired: all the same to the browser
      return err(new FederatedAuthenticationFailedError());
    }
  }

  async #redeem(
    code: string,
    codeVerifier: string,
  ): Promise<string | undefined> {
    const response = await this.fetchFn(this.settings.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: codeVerifier,
        client_id: this.settings.clientId,
        client_secret: this.settings.clientSecret,
        redirect_uri: this.settings.redirectUri,
      }),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    return typeof body === 'object' &&
      body !== null &&
      'id_token' in body &&
      typeof body.id_token === 'string'
      ? body.id_token
      : undefined;
  }
}
