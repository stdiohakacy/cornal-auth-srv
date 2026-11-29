import type { OidcProvider } from '../application/ports.js';

/** No GOOGLE_OIDC_CLIENT_ID: use cases answer PROVIDER_DISABLED before calling anything else. */
export const disabledOidcProvider: OidcProvider = {
  enabled: false,
  authorizationUrl: () => {
    throw new Error('Google sign-in is not configured');
  },
  exchange: () => Promise.reject(new Error('Google sign-in is not configured')),
};
