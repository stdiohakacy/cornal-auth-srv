import { z } from 'zod';

/** Google sign-in + linked identities (`/auth/oidc/google/*`, `/iam/me/identities`). Pure Zod. */
const Param = z.string().min(1).max(2048);

/** What Google appends to the redirect URI. Unknown parameters (scope, authuser, ...) are dropped. */
export const OidcCallbackQuerySchema = z.object({
  state: Param.optional(),
  code: Param.optional(),
  error: Param.optional(),
});
export type OidcCallbackQuery = z.infer<typeof OidcCallbackQuerySchema>;

export const StartLinkResponseSchema = z.strictObject({
  /** Navigate the browser here (the `cornal_oidc` cookie was set by this response). */
  authorizationUrl: z.string(),
});
export type StartLinkResponse = z.infer<typeof StartLinkResponseSchema>;

export const IdentitiesResponseSchema = z.strictObject({
  /** False for social-only accounts: their last identity cannot be unlinked. */
  hasPassword: z.boolean(),
  identities: z.array(
    z.strictObject({
      id: z.string(),
      provider: z.enum(['google']),
      email: z.string().nullable(),
      linkedAt: z.string(),
      lastUsedAt: z.string().nullable(),
    }),
  ),
});
export type IdentitiesResponse = z.infer<typeof IdentitiesResponseSchema>;

export const IdentityIdParamSchema = z.uuid();
