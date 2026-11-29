import type { CookieOptions } from 'express';
import { FEDERATION_POLICY } from '../domain/federation-policy.js';

/** Binds an OIDC `state` to the browser that started it (its sha256 is stored with the state). */
export const OIDC_COOKIE_NAME = 'cornal_oidc';

/**
 * Lax, not Strict: the callback is a top-level navigation coming from Google, and a Strict cookie
 * would not be sent with it. Scoped to /auth/oidc, unreadable by scripts.
 */
export const OIDC_COOKIE_OPTIONS: CookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  path: '/auth/oidc',
};

export const oidcCookieOptions = (): CookieOptions => ({
  ...OIDC_COOKIE_OPTIONS,
  // express takes milliseconds
  maxAge: FEDERATION_POLICY.stateTtlMs,
});

export function readOidcCookie(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0 && part.slice(0, separator).trim() === OIDC_COOKIE_NAME)
      return part.slice(separator + 1).trim();
  }
  return undefined;
}
