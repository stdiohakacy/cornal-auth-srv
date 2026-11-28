import { minutes } from '#src/shared/domain/duration.js';

export const REVOCATION_POLICY = {
  /**
   * An entry outlives the access token it targets by this much, covering verifier clock skew
   * (verification leeway is 30s). With the 600s access TTL an entry lives 11 minutes.
   */
  expiryLeewayMs: minutes(1),
} as const;
