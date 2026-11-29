import { OutboxTransport, type OutboxMessage } from '@nestjs/outbox';
import { headers as natsHeaders } from '@nats-io/transport-node';
import type { NatsClient } from './nats-client.js';

const PUBLISH_TIMEOUT_MS = 5000;

/**
 * Publishes audit copies with `js.publish`: resolving means JetStream stored the message (PubAck).
 * `Nats-Msg-Id` = outbox id, so a retry inside the stream's duplicate window is dropped by the
 * broker; later duplicates are absorbed by `ON CONFLICT DO NOTHING` in the audit writer.
 */
export class JetStreamTransport extends OutboxTransport {
  constructor(private readonly client: NatsClient) {
    super();
  }

  /** An emit cannot be cancelled mid-flight; the PubAck timeout bounds it instead of `signal`. */
  async publish(
    message: OutboxMessage,
    _options?: { signal: AbortSignal },
  ): Promise<void> {
    const js = await this.client.jetstream();
    const hdrs = natsHeaders();
    for (const [name, value] of Object.entries(message.headers))
      hdrs.set(name, value);
    await js.publish(
      this.client.subjectOf(message.topic),
      JSON.stringify({
        id: message.id,
        topic: message.topic,
        headers: message.headers,
        createdAt: message.createdAt,
        payload: message.payload,
      }),
      { msgID: message.id, headers: hdrs, timeout: PUBLISH_TIMEOUT_MS },
    );
  }
}
