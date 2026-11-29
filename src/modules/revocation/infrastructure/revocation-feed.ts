import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { RevocationMap } from '#src/sdk/revocation-map.js';
import type { Clock } from '#src/shared/application/ports.js';
import { seconds } from '#src/shared/domain/duration.js';
import type { RevocationSnapshotReader } from '../application/ports.js';

/** Nest's Logger and pino both fit. */
export type FeedLogger = {
  log(message: string): void;
  warn(message: string): void;
  debug(message: string): void;
};

type FeedSource = 'stream' | 'snapshot';

/** How late an XREAD BLOCK reply may be before the connection counts as dead. */
const STREAM_REPLY_MARGIN_MS = 500;

export type FeedPolling = {
  readonly blockMs: number;
  readonly fallbackPollMs: number;
  readonly pruneEveryMs: number;
  readonly batch: number;
};

export const REVOCATION_POLL: FeedPolling = {
  /** XREAD BLOCK: a new entry arrives at once, a quiet stream costs one call per second. */
  blockMs: seconds(1),
  /** While Redis is unreachable, reload the PG snapshot this often (SD §1.3). */
  fallbackPollMs: seconds(2),
  pruneEveryMs: seconds(10),
  batch: 500,
};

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
 * Keeps a process's RevocationMap current (auth-srv roles that mount AccessTokenGuard, authz-agent).
 * Framework-free: auth-srv drives it through RevocationFeedLifecycle, the agent calls start/stop.
 * Start and every recovery: remember the stream's last id, load the live PG snapshot, then read
 * the stream from that id (the overlap is re-applied, which is harmless). Redis down: reload the
 * PG snapshot every 2s until it answers again.
 */
export class RevocationFeed {
  readonly #map: RevocationMap;
  readonly #redis: Redis;
  readonly #reader: RevocationSnapshotReader;
  readonly #clock: Clock;
  readonly #stream: string;
  readonly #logger: FeedLogger;
  readonly #poll: FeedPolling;
  readonly #stop = new AbortController();
  #blocking: Redis | undefined;
  #cursor: string | undefined;
  #loop: Promise<void> | undefined;
  #lastPruneMs = 0;
  #resyncNow = false;
  /** Sources currently failing; one warning per outage of each, not one per retry. */
  readonly #outages = new Set<FeedSource>();
  #lastLagMs: number | undefined;
  #lastSyncAtMs: number | undefined;
  readonly #onApplied: ((lagMs: number) => void) | undefined;

  constructor(deps: {
    readonly map: RevocationMap;
    readonly redis: Redis;
    readonly reader: RevocationSnapshotReader;
    readonly clock: Clock;
    readonly stream: string;
    readonly logger: FeedLogger;
    readonly poll?: Partial<FeedPolling>;
    /** Commit→apply delay of each stream entry (metrics: revocation lag histogram). */
    readonly onApplied?: (lagMs: number) => void;
  }) {
    this.#onApplied = deps.onApplied;
    this.#map = deps.map;
    this.#redis = deps.redis;
    this.#reader = deps.reader;
    this.#clock = deps.clock;
    this.#stream = deps.stream;
    this.#logger = deps.logger;
    this.#poll = { ...REVOCATION_POLL, ...deps.poll };
  }

  /** Commit→apply delay of the last stream entry (`revocation_lag_ms`). */
  get lastLagMs(): number | undefined {
    return this.#lastLagMs;
  }

  /** Last time the map was known current (a snapshot or a stream read). */
  get lastSyncAtMs(): number | undefined {
    return this.#lastSyncAtMs;
  }

  /** How long the map may have missed revocations; Infinity before the first successful sync. */
  staleForMs(nowMs: number): number {
    return this.#lastSyncAtMs === undefined
      ? Infinity
      : Math.max(0, nowMs - this.#lastSyncAtMs);
  }

  /** Never rejects: a failed first sync is logged and retried by the loop. */
  async start(): Promise<void> {
    // XREAD BLOCK holds its connection: give it one of its own.
    // commandTimeout: a peer that vanishes without FIN/RST (network partition, removed container)
    // would otherwise leave XREAD waiting forever, and the snapshot fallback would never start.
    this.#blocking = this.#redis.duplicate({
      lazyConnect: true,
      commandTimeout: this.#poll.blockMs + STREAM_REPLY_MARGIN_MS,
    });
    // failures surface through the commands (and #warnOutage); don't log every reconnect
    this.#blocking.on('error', () => undefined);
    await this.#blocking.connect().catch(() => undefined);
    try {
      await this.#resync();
    } catch {
      this.#cursor = undefined; // #resync already reported which source failed
    }
    this.#loop = this.#run();
  }

  async stop(): Promise<void> {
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
          // right after the stream fails, load the snapshot at once; then every fallbackPollMs
          if (this.#resyncNow) this.#resyncNow = false;
          else await this.#pause();
          await this.#resync();
        } else {
          await this.#readStream(this.#cursor).catch((error: unknown) => {
            this.#warnOutage('stream', error);
            this.#resyncNow = true;
            throw error;
          });
        }
        this.#prune();
      } catch {
        if (this.#stopped) return;
        this.#cursor = undefined;
      }
    }
  }

  async #resync(): Promise<void> {
    this.#cursor = await this.#lastStreamId();
    const now = this.#clock.now();
    const entries = await this.#reader.live(now).catch((error: unknown) => {
      this.#warnOutage('snapshot', error);
      throw error;
    });
    this.#recovered('snapshot');
    for (const entry of entries) {
      this.#map.apply({
        kind: entry.kind,
        subjectId: entry.subjectId,
        minVersion: entry.minVersion,
        expiresAtMs: Date.parse(entry.expiresAt),
      });
    }
    this.#lastSyncAtMs = now.getTime();
    if (this.#cursor !== undefined) this.#recovered('stream');
  }

  /** Id to read after; '0-0' for an empty stream; undefined while Redis is unreachable. */
  async #lastStreamId(): Promise<string | undefined> {
    try {
      const blocking = this.#blocking;
      if (blocking === undefined) throw new Error('Feed not started');
      // the timed-out connection: a dead peer must not stall the resync either
      const [last] = await blocking.xrevrange(
        this.#stream,
        '+',
        '-',
        'COUNT',
        1,
      );
      return last?.[0] ?? '0-0';
    } catch (error) {
      this.#warnOutage('stream', error);
      return undefined;
    }
  }

  async #readStream(cursor: string): Promise<void> {
    const blocking = this.#blocking;
    if (blocking === undefined) throw new Error('Feed not started');
    // ioredis types XREAD loosely; the reply shape is fixed by the command.
    const reply = (await blocking.xread(
      'COUNT',
      this.#poll.batch,
      'BLOCK',
      this.#poll.blockMs,
      'STREAMS',
      this.#stream,
      cursor,
    )) as XReadReply;
    const nowMs = this.#clock.now().getTime();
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
    this.#map.apply(entry);
    this.#lastLagMs = Math.max(0, nowMs - issuedAtMs);
    this.#onApplied?.(this.#lastLagMs);
    this.#logger.debug(`revocation applied, lagMs=${this.#lastLagMs}`);
  }

  #prune(): void {
    const nowMs = this.#clock.now().getTime();
    if (nowMs - this.#lastPruneMs < this.#poll.pruneEveryMs) return;
    this.#lastPruneMs = nowMs;
    this.#map.prune(nowMs);
  }

  async #pause(): Promise<void> {
    await sleep(this.#poll.fallbackPollMs, undefined, {
      signal: this.#stop.signal,
    }).catch(() => undefined);
  }

  /** One warning per outage of each source, not one per retry. */
  #warnOutage(source: FeedSource, error: unknown): void {
    if (this.#outages.has(source) || this.#stopped) return;
    this.#outages.add(source);
    const detail = error instanceof Error ? error.message : String(error);
    const message =
      source === 'stream'
        ? `Revocation stream unreachable, reloading the snapshot source every ${this.#poll.fallbackPollMs}ms`
        : 'Revocation snapshot source unreachable';
    this.#logger.warn(`${message}: ${detail}`);
  }

  #recovered(source: FeedSource): void {
    if (this.#outages.delete(source))
      this.#logger.log(`Revocation ${source} reachable again`);
  }
}
