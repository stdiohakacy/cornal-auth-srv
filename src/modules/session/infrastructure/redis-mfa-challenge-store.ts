import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { inSeconds } from '#src/shared/domain/duration.js';
import { orUnavailable } from '#src/shared/infrastructure/redis/redis-unavailable.js';
import type { MfaChallenge, MfaChallengeStore } from '../application/ports.js';
import { MFA_CHALLENGE_POLICY } from '../domain/session-policy.js';

/**
 * Counts the attempt before anything else, atomically. A missing key stays missing (HINCRBY would
 * create it), and the attempt past the limit deletes the challenge.
 */
const ATTEMPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return nil end
local attempts = redis.call('HINCRBY', KEYS[1], 'attempts', 1)
if attempts > tonumber(ARGV[1]) then
  redis.call('DEL', KEYS[1])
  return nil
end
return redis.call('HMGET', KEYS[1], 'userId', 'tokenVersion', 'fingerprint', 'amr')
`;

/** HMGET gives null for a missing field: `amr` is absent on challenges written before Phase 9. */
const isReply = (
  value: unknown,
): value is [string, string, string, string | null] =>
  Array.isArray(value) &&
  value.length === 4 &&
  value.slice(0, 3).every((item) => typeof item === 'string') &&
  (typeof value[3] === 'string' || value[3] === null);

const LEGACY_AMR = ['pwd'] as const;

function parseAmr(raw: string | null): readonly string[] | undefined {
  if (raw === null) return LEGACY_AMR;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((item) => typeof item === 'string')
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

/** Keyed by sha256(challengeId): a Redis dump does not hand out live challenges. */
export class RedisMfaChallengeStore implements MfaChallengeStore {
  readonly #ttlMs: number;
  readonly #maxAttempts: number;

  constructor(
    private readonly redis: Redis,
    policy: { ttlMs?: number; maxAttempts?: number } = {},
  ) {
    this.#ttlMs = policy.ttlMs ?? MFA_CHALLENGE_POLICY.ttlMs;
    this.#maxAttempts = policy.maxAttempts ?? MFA_CHALLENGE_POLICY.maxAttempts;
  }

  async create(
    input: MfaChallenge & { readonly fingerprint: string },
  ): Promise<{ challengeId: string; expiresInSeconds: number }> {
    const challengeId = randomBytes(32).toString('base64url');
    const key = this.#key(challengeId);
    await orUnavailable(() =>
      this.redis
        .multi()
        .hset(key, {
          userId: input.userId,
          tokenVersion: String(input.tokenVersion),
          fingerprint: input.fingerprint,
          amr: JSON.stringify(input.amr),
          attempts: '0',
        })
        .pexpire(key, this.#ttlMs)
        .exec(),
    );
    return { challengeId, expiresInSeconds: inSeconds(this.#ttlMs) };
  }

  async attempt(
    challengeId: string,
    fingerprint: string,
  ): Promise<MfaChallenge | undefined> {
    const reply: unknown = await orUnavailable(() =>
      this.redis.eval(ATTEMPT, 1, this.#key(challengeId), this.#maxAttempts),
    );
    if (!isReply(reply)) return undefined;
    const [userId, tokenVersion, stored, rawAmr] = reply;
    const amr = parseAmr(rawAmr);
    if (amr === undefined) return undefined;
    const presented = Buffer.from(fingerprint);
    const expected = Buffer.from(stored);
    if (
      presented.length !== expected.length ||
      !timingSafeEqual(presented, expected)
    )
      return undefined;
    return { userId, tokenVersion: Number(tokenVersion), amr };
  }

  async consume(challengeId: string): Promise<void> {
    await orUnavailable(() => this.redis.del(this.#key(challengeId)));
  }

  #key(challengeId: string): string {
    return `mfa:challenge:${createHash('sha256').update(challengeId).digest('hex')}`;
  }
}
