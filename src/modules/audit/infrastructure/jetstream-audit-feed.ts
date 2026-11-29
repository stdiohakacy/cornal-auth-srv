import { AckPolicy, jetstreamManager } from '@nats-io/jetstream';
import { nanos } from '@nats-io/transport-node';
import { SECOND_MS } from '#src/shared/domain/duration.js';
import type { NatsClient } from '#src/shared/infrastructure/nats/nats-client.js';
import type { AuditFeed, FeedMessage } from '../application/ports.js';

export const AUDIT_WRITER_CONSUMER = 'audit-writer';
/** The JS client refuses a pull shorter than 1 s; the batch window is cut client-side instead. */
const MIN_PULL_EXPIRES_MS = SECOND_MS;

const parse = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined; // malformed: the writer terminates it
  }
};

/** Durable pull consumer on the audit stream; explicit acks, redelivery after 30 s. */
export class JetStreamAuditFeed implements AuditFeed {
  #ready: Promise<void> | undefined;

  constructor(
    private readonly client: NatsClient,
    private readonly consumerName = AUDIT_WRITER_CONSUMER,
  ) {}

  async fetch(max: number, expiresMs: number): Promise<FeedMessage[]> {
    await this.#ensureConsumer();
    const js = await this.client.jetstream();
    const consumer = await js.consumers.get(
      this.client.streamName,
      this.consumerName,
    );
    const messages = await consumer.fetch({
      max_messages: max,
      expires: Math.max(MIN_PULL_EXPIRES_MS, expiresMs),
    });
    const batch: FeedMessage[] = [];
    const deadline = setTimeout(() => void messages.close(), expiresMs);
    try {
      for await (const message of messages) {
        batch.push({
          data: parse(message.string()),
          ack: () => message.ack(),
          nak: () => message.nak(),
          term: () => message.term(),
        });
        if (batch.length >= max) break;
      }
    } finally {
      clearTimeout(deadline);
    }
    return batch;
  }

  #ensureConsumer(): Promise<void> {
    this.#ready ??= (async () => {
      await this.client.ensureStream();
      const jsm = await jetstreamManager(await this.client.connection());
      try {
        await jsm.consumers.info(this.client.streamName, this.consumerName);
      } catch {
        await jsm.consumers.add(this.client.streamName, {
          durable_name: this.consumerName,
          ack_policy: AckPolicy.Explicit,
          ack_wait: nanos(30 * SECOND_MS),
          max_ack_pending: 5000,
        });
      }
    })().catch((error: unknown) => {
      this.#ready = undefined;
      throw error;
    });
    return this.#ready;
  }
}
