import { minutes } from '#src/shared/domain/duration.js';

/** SD§3.5. Reviewed code, not env. */
export const FEDERATION_POLICY = {
  /** state + nonce + PKCE verifier lifetime in Redis. */
  stateTtlMs: minutes(10),
  /** Linking from settings needs a sign-in at most this old (step-up). */
  linkMaxAuthAgeMs: minutes(10),
} as const;
