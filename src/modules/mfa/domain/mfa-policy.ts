import { seconds } from '#src/shared/domain/duration.js';

/** TOTP and recovery-code policy (RFC 6238 defaults that every authenticator app supports). */
export const MFA_POLICY = {
  digits: 6,
  periodMs: seconds(30),
  /** Steps accepted on each side of now, for clock skew. */
  window: 1,
  secretBytes: 20,
  recoveryCodeCount: 10,
} as const;
