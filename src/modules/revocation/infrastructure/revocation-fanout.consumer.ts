import { OnOutboxMessage } from '@nestjs/outbox';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { REVOCATION_ISSUED } from '../domain/revocation-issued.js';

/** Redis stream (for XREAD catch-up) and pub/sub channel (for push) share this name. */
export const REVOCATION_STREAM = 'revocations';
/** Approximate cap: far more than one access-TTL window of revocations. */
export const REVOCATION_STREAM_MAXLEN = 100_000;

const RevocationIssuedEventSchema = z.object({
  type: z.literal(REVOCATION_ISSUED),
  occurredAt: z.iso.datetime(),
  payload: z.object({
    kind: z.enum(['user', 'session', 'membership', 'org']),
    subjectId: z.string(),
    minVersion: z.number().int().nullable(),
    reason: z.string(),
    expiresAt: z.iso.datetime(),
  }),
});

/**
 * `worker` role. Pushes each committed revocation to every verifier: XADD for agents catching
 * up after a gap, PUBLISH for the live path. Redelivery only appends a duplicate, which
 * RevocationMap.apply ignores.
 */
export class RevocationFanoutConsumer {
  constructor(
    private readonly redis: Redis,
    private readonly stream: string,
  ) {}

  @OnOutboxMessage(REVOCATION_ISSUED, { consumer: 'revocation-fanout' })
  async fanOut(message: unknown): Promise<void> {
    const event = RevocationIssuedEventSchema.parse(message);
    const { kind, subjectId, minVersion, reason, expiresAt } = event.payload;
    const expiresAtMs = Date.parse(expiresAt);
    // issued inside the committing transaction: the start of the commit→apply lag
    const issuedAtMs = Date.parse(event.occurredAt);
    const results = await this.redis
      .multi()
      .xadd(
        this.stream,
        'MAXLEN',
        '~',
        REVOCATION_STREAM_MAXLEN,
        '*',
        'kind',
        kind,
        'subjectId',
        subjectId,
        'minVersion',
        minVersion === null ? '' : String(minVersion),
        'expiresAtMs',
        String(expiresAtMs),
        'issuedAtMs',
        String(issuedAtMs),
        'reason',
        reason,
      )
      .publish(
        this.stream,
        JSON.stringify({
          kind,
          subjectId,
          minVersion,
          expiresAtMs,
          issuedAtMs,
        }),
      )
      .exec();
    const failure = results?.find(([error]) => error !== null)?.[0];
    if (results === null || failure) {
      throw failure ?? new Error('Revocation fan-out transaction was aborted');
    }
  }
}
