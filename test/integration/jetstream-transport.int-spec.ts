import { randomUUIDv7 } from 'node:crypto';
import { jetstreamManager } from '@nats-io/jetstream';
import type { OutboxMessage } from '@nestjs/outbox';
import { JetStreamTransport } from '../../src/shared/infrastructure/nats/jetstream.transport.js';
import { NatsClient } from '../../src/shared/infrastructure/nats/nats-client.js';
import { testNatsUrl } from './support/nats.js';

const message = (id: string): OutboxMessage => ({
  id,
  topic: 'audit.session.started',
  payload: { type: 'session.started', payload: { userId: 'u1' } },
  headers: { 'x-request-id': 'req-1' },
  key: null,
  createdAt: Date.UTC(2026, 10, 29),
  availableAt: Date.UTC(2026, 10, 29),
  attempts: 0,
  lastError: null,
});
const options = () => ({ signal: new AbortController().signal });

describe('JetStreamTransport (integration, NATS)', () => {
  const stream = `AUDIT_TEST_${randomUUIDv7().replaceAll('-', '').slice(-12)}`;
  let client: NatsClient;
  let transport: JetStreamTransport;

  beforeAll(() => {
    client = new NatsClient(
      [testNatsUrl()],
      stream,
      `${stream.toLowerCase()}.`,
    );
    transport = new JetStreamTransport(client);
  });

  afterAll(async () => {
    const jsm = await jetstreamManager(await client.connection());
    await jsm.streams.delete(stream);
    await client.close();
  });

  it('publish stores the envelope with Nats-Msg-Id = message id', async () => {
    const id = randomUUIDv7();

    await transport.publish(message(id), options());

    const jsm = await jetstreamManager(await client.connection());
    const stored = await jsm.streams.getMessage(stream, {
      last_by_subj: client.subjectOf('audit.session.started'),
    });
    expect(stored?.header.get('Nats-Msg-Id')).toBe(id);
    expect(stored?.header.get('x-request-id')).toBe('req-1');
    expect(stored?.json()).toEqual({
      id,
      topic: 'audit.session.started',
      headers: { 'x-request-id': 'req-1' },
      createdAt: Date.UTC(2026, 10, 29),
      payload: { type: 'session.started', payload: { userId: 'u1' } },
    });
  });

  it('publishing the same id twice stores it once', async () => {
    const id = randomUUIDv7();
    const jsm = await jetstreamManager(await client.connection());
    const before = (await jsm.streams.info(stream)).state.messages;

    await transport.publish(message(id), options());
    await transport.publish(message(id), options());

    expect((await jsm.streams.info(stream)).state.messages).toBe(before + 1);
  });

  it('publish throws when NATS is unreachable', async () => {
    const down = new JetStreamTransport(
      new NatsClient(['nats://127.0.0.1:1'], stream, 'down.'),
    );

    await expect(
      down.publish(message(randomUUIDv7()), options()),
    ).rejects.toThrow();
  });
});
