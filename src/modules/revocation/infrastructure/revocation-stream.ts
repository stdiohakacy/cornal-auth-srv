/** Redis stream (for XREAD catch-up) and pub/sub channel (for push) share this name. */
export const REVOCATION_STREAM = 'revocations';
/** Approximate cap: far more than one access-TTL window of revocations. */
export const REVOCATION_STREAM_MAXLEN = 100_000;
