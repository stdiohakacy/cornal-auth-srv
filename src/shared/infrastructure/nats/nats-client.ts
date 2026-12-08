import {
  type JetStreamClient,
  jetstream,
  jetstreamManager,
  RetentionPolicy,
  StorageType,
} from '@nats-io/jetstream';
import { connect, type NatsConnection, nanos } from '@nats-io/transport-node';
import { DAY_MS, minutes } from '#src/shared/domain/duration.js';

const CONNECT_TIMEOUT_MS = 2000;

/**
 * One lazy NATS connection per process. Nothing connects at boot: roles and tests that never
 * publish or read audit messages do not need NATS. The audit stream is created on first use.
 */
export class NatsClient {
  #connection: Promise<NatsConnection> | undefined;
  #stream: Promise<void> | undefined;

  /**
   * `subjectPrefix` namespaces the subjects (`<prefix>audit.>`): JetStream refuses two streams on
   * overlapping subjects, so tests get their own prefix next to the real `AUDIT` stream.
   */
  constructor(
    private readonly servers: readonly string[],
    readonly streamName: string,
    private readonly subjectPrefix = '',
    private readonly replicas = 1,
  ) {}

  /** NATS subject an outbox topic is published on. */
  subjectOf(topic: string): string {
    return `${this.subjectPrefix}${topic}`;
  }

  connection(): Promise<NatsConnection> {
    this.#connection ??= connect({
      servers: [...this.servers],
      timeout: CONNECT_TIMEOUT_MS,
      name: 'cornal-auth-srv',
    }).catch((error: unknown) => {
      this.#connection = undefined; // retry on the next call
      throw error;
    });
    return this.#connection;
  }

  async jetstream(): Promise<JetStreamClient> {
    await this.ensureStream();
    return jetstream(await this.connection());
  }

  /** `audit.>` for 7 days, duplicates (same Nats-Msg-Id) dropped for 2 minutes. */
  ensureStream(): Promise<void> {
    this.#stream ??= (async () => {
      const jsm = await jetstreamManager(await this.connection());
      try {
        await jsm.streams.info(this.streamName);
      } catch {
        await jsm.streams.add({
          name: this.streamName,
          subjects: [`${this.subjectPrefix}audit.>`],
          storage: StorageType.File,
          retention: RetentionPolicy.Limits,
          max_age: nanos(7 * DAY_MS),
          duplicate_window: nanos(minutes(2)),
          num_replicas: this.replicas,
        });
      }
    })().catch((error: unknown) => {
      this.#stream = undefined;
      throw error;
    });
    return this.#stream;
  }

  async close(): Promise<void> {
    const pending = this.#connection;
    this.#connection = undefined;
    this.#stream = undefined;
    if (pending === undefined) return;
    try {
      await (await pending).drain();
    } catch {
      // never connected, or already closed
    }
  }
}
