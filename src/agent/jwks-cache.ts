import {
  createLocalJWKSet,
  errors,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
} from 'jose';
import type { FeedLogger } from '#src/modules/revocation/infrastructure/revocation-feed.js';
import { minutes, seconds } from '#src/shared/domain/duration.js';

export const JWKS_REFRESH = {
  everyMs: minutes(5),
  /** Until the first load succeeds. */
  retryMs: seconds(5),
  /** A forged `kid` must not turn every request into a JWKS fetch. */
  unknownKidGapMs: seconds(30),
} as const;

type LocalKeySet = ReturnType<typeof createLocalJWKSet>;

/**
 * Background-refreshed JWKS. Unlike `createRemoteJWKSet`, it never fetches on the request path
 * when its copy ages out, and a failed fetch keeps the last good keys: verification keeps
 * working while auth-api is down (SD §1.1). An unknown `kid` triggers one refetch per 30s.
 */
export class JwksCache {
  #local: LocalKeySet = createLocalJWKSet({ keys: [] });
  #loaded = false;
  /** Only unknown-kid refetches count: a scheduled refresh must not delay a key rotation. */
  #lastKidFetchMs = Number.NEGATIVE_INFINITY;
  #inflight: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(
    private readonly fetchJwks: () => Promise<JSONWebKeySet>,
    private readonly nowMs: () => number,
    private readonly logger: FeedLogger,
    policy: { everyMs?: number } = {},
  ) {
    this.#everyMs = policy.everyMs ?? JWKS_REFRESH.everyMs;
  }

  readonly #everyMs: number;

  get loaded(): boolean {
    return this.#loaded;
  }

  readonly getKey: JWTVerifyGetKey = async (header, token) => {
    try {
      return await this.#local(header, token);
    } catch (error) {
      if (!(error instanceof errors.JWKSNoMatchingKey)) throw error;
      const pending =
        this.#inflight ??
        (this.nowMs() - this.#lastKidFetchMs >= JWKS_REFRESH.unknownKidGapMs
          ? this.#refetchForKid()
          : undefined);
      if (pending === undefined) throw error;
      await pending;
      return this.#local(header, token);
    }
  };

  /** First load, then refresh every 5 minutes (every 5s until the first load succeeds). */
  async start(): Promise<void> {
    await this.refresh();
    this.#schedule();
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
  }

  /** One fetch at a time; failures keep the current keys. */
  refresh(): Promise<void> {
    this.#inflight ??= this.#fetch().finally(() => {
      this.#inflight = undefined;
    });
    return this.#inflight;
  }

  #refetchForKid(): Promise<void> {
    this.#lastKidFetchMs = this.nowMs();
    return this.refresh();
  }

  async #fetch(): Promise<void> {
    try {
      const jwks = await this.fetchJwks();
      this.#local = createLocalJWKSet(jwks);
      this.#loaded = true;
    } catch (error) {
      this.logger.warn(
        `JWKS refresh failed, keeping ${this.#loaded ? 'the last good keys' : 'no keys'}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  #schedule(): void {
    if (this.#stopped) return;
    const delay = this.#loaded ? this.#everyMs : JWKS_REFRESH.retryMs;
    this.#timer = setTimeout(() => {
      void this.refresh().then(() => this.#schedule());
    }, delay);
    this.#timer.unref();
  }
}
