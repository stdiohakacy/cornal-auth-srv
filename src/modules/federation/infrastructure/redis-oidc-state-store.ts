import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { orUnavailable } from '#src/shared/infrastructure/redis/redis-unavailable.js';
import type {
  OidcStateStore,
  PendingAuthorization,
} from '../application/ports.js';

const PendingSchema = z.strictObject({
  nonce: z.string().min(1),
  codeVerifier: z.string().min(1),
  bindingHash: z.string().min(1),
  intent: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('login') }),
    z.strictObject({ kind: z.literal('link'), userId: z.string().min(1) }),
  ]),
});

/** Keyed by sha256(state): a Redis dump does not hand out live authorizations. */
export class RedisOidcStateStore implements OidcStateStore {
  constructor(private readonly redis: Redis) {}

  async save(
    state: string,
    value: PendingAuthorization,
    ttlMs: number,
  ): Promise<void> {
    await orUnavailable(() =>
      this.redis.set(this.#key(state), JSON.stringify(value), 'PX', ttlMs),
    );
  }

  async consume(state: string): Promise<PendingAuthorization | undefined> {
    const raw = await orUnavailable(() => this.redis.getdel(this.#key(state)));
    if (raw === null) return undefined;
    try {
      const parsed = PendingSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  #key(state: string): string {
    return `oidc:state:${createHash('sha256').update(state).digest('hex')}`;
  }
}
