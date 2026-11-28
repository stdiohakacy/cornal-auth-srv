import { setTimeout as sleep } from 'node:timers/promises';
import {
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { RevocationMap } from '#src/sdk/revocation-map.js';
import type { Clock } from '#src/shared/application/ports.js';
import { seconds } from '#src/shared/domain/duration.js';
import type { RevocationSnapshotReader } from '../application/ports.js';

export const REVOCATION_POLL = {
  /** XREAD BLOCK: a new entry arrives at once, a quiet stream costs one call per second. */
  blockMs: seconds(1),
  /** While Redis is unreachable, reload the PG snapshot this often (SD §1.3). */
  fallbackPollMs: seconds(2),
  pruneEveryMs: seconds(10),
  batch: 500,
} as const;

const StreamEntrySchema = z.object({
  kind: z.enum(['user', 'session', 'membership', 'org']),
  subjectId: z.string().min(1),
  minVersion: z.union([
    z.literal('').transform(() => null),
    z.coerce.number().int(),
  ]),
  expiresAtMs: z.coerce.number().int(),
  issuedAtMs: z.coerce.number().int(),
});

type XReadReply = [string, [string, string[]][]][] | null;

const fieldsOf = (flat: readonly string[]): Record<string, string> => {
  const fields: Record<string, string> = {};
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const key = flat[i];
    const value = flat[i + 1];
    if (key !== undefined && value !== undefined) fields[key] = value;
  }
  return fields;
};

/**
 * Keeps this process's RevocationMap current (roles that mount AccessTokenGuard).
 * Start and every recovery: remember the stream's last id, load the live PG snapshot, then read
 * the stream from that id (the overlap is re-applied, which is harmless). Redis down: reload the
 * PG snapshot every 2s until it answers again.
 */
export class RevocationFeed
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  readonly #logger = new Logger(RevocationFeed.name);
  readonly #stop = new AbortController();
  #blocking: Redis | undefined;
  #cursor: string | undefined;
  #loop: Promise<void> | undefined;
  #lastPruneMs = 0;
  #outage = false;
  #lastLagMs: number | undefined;
  #lastSyncAtMs: number | undefined;

  constructor(
    private readonly map: RevocationMap,
    private readonly redis: Redis,
    private readonly reader: RevocationSnapshotReader,
    private readonly clock: Clock,
    private readonly stream: string,
  ) {}

  /** Commit→apply delay of the last stream entry (`revocation_lag_ms`). */
  get lastLagMs(): number | undefined {
    return this.#lastLagMs;
  }

  /** Last time the map was known current (a snapshot or a stream read). */
  get lastSyncAtMs(): number | undefined {
    return this.#lastSyncAtMs;
  }

  async onApplicationBootstrap(): Promise<void> {
    // XREAD BLOCK holds its connection: give it one of its own.
    this.#blocking = this.redis.duplicate({ lazyConnect: true });
    // failures surface through the commands (and #warnOutage); don't log every reconnect
    this.#blocking.on('error', () => undefined);
    await this.#blocking.connect().catch(() => undefined);
    await this.#resync();
    this.#loop = this.#run();
  }

  async onApplicationShutdown(): Promise<void> {
    this.#stop.abort();
    this.#blocking?.disconnect();
    await this.#loop;
  }

  get #stopped(): boolean {
    return this.#stop.signal.aborted;
  }

  async #run(): Promise<void> {
    while (!this.#stopped) {
      try {
        if (this.#cursor === undefined) {
          await this.#pause();
          await this.#resync();
        } else {
          await this.#readStream(this.#cursor);
        }
        this.#prune();
      } catch (error) {
        if (this.#stopped) return;
        this.#warnOutage(error);
        this.#cursor = undefined;
      }
    }
  }

  async #resync(): Promise<void> {
    this.#cursor = await this.#lastStreamId();
    const now = this.clock.now();
    for (const entry of await this.reader.live(now)) {
      this.map.apply({
        kind: entry.kind,
        subjectId: entry.subjectId,
        minVersion: entry.minVersion,
        expiresAtMs: Date.parse(entry.expiresAt),
      });
    }
    this.#lastSyncAtMs = now.getTime();
    if (this.#cursor !== undefined && this.#outage) {
      this.#outage = false;
      this.#logger.log('Revocation stream reachable again');
    }
  }

  /** Id to read after; '0-0' for an empty stream; undefined while Redis is unreachable. */
  async #lastStreamId(): Promise<string | undefined> {
    try {
      const [last] = await this.redis.xrevrange(
        this.stream,
        '+',
        '-',
        'COUNT',
        1,
      );
      return last?.[0] ?? '0-0';
    } catch (error) {
      this.#warnOutage(error);
      return undefined;
    }
  }

  async #readStream(cursor: string): Promise<void> {
    const blocking = this.#blocking;
    if (blocking === undefined) throw new Error('Feed not started');
    // ioredis types XREAD loosely; the reply shape is fixed by the command.
    const reply = (await blocking.xread(
      'COUNT',
      REVOCATION_POLL.batch,
      'BLOCK',
      REVOCATION_POLL.blockMs,
      'STREAMS',
      this.stream,
      cursor,
    )) as XReadReply;
    const nowMs = this.clock.now().getTime();
    this.#lastSyncAtMs = nowMs;
    for (const [, entries] of reply ?? []) {
      for (const [id, flat] of entries) {
        this.#applyEntry(id, flat, nowMs);
        this.#cursor = id; // advance even past a malformed entry
      }
    }
  }

  #applyEntry(id: string, flat: readonly string[], nowMs: number): void {
    const parsed = StreamEntrySchema.safeParse(fieldsOf(flat));
    if (!parsed.success) {
      this.#logger.warn(`Skipping malformed revocation entry ${id}`);
      return;
    }
    const { issuedAtMs, ...entry } = parsed.data;
    this.map.apply(entry);
    this.#lastLagMs = Math.max(0, nowMs - issuedAtMs);
    this.#logger.debug({ msg: 'revocation applied', lagMs: this.#lastLagMs });
  }

  #prune(): void {
    const nowMs = this.clock.now().getTime();
    if (nowMs - this.#lastPruneMs < REVOCATION_POLL.pruneEveryMs) return;
    this.#lastPruneMs = nowMs;
    this.map.prune(nowMs);
  }

  async #pause(): Promise<void> {
    await sleep(REVOCATION_POLL.fallbackPollMs, undefined, {
      signal: this.#stop.signal,
    }).catch(() => undefined);
  }

  /** One warning per outage, not one per retry. */
  #warnOutage(error: unknown): void {
    if (this.#outage || this.#stopped) return;
    this.#outage = true;
    this.#logger.warn(
      `Revocation stream unreachable, polling the PG snapshot: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
