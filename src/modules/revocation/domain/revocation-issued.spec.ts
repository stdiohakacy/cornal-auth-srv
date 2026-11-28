import { randomUUIDv7 } from 'node:crypto';
import { minutes } from '#src/shared/domain/duration.js';
import { revocationIssued } from './revocation-issued.js';

const now = new Date('2026-01-01T00:00:00Z');

describe('revocationIssued', () => {
  it('expires one access TTL plus a minute after issue', () => {
    const event = revocationIssued(
      {
        kind: 'user',
        subjectId: randomUUIDv7(),
        minVersion: 3,
        reason: 'password_change',
      },
      now,
      minutes(10),
    );

    expect(event.payload.expiresAt).toBe('2026-01-01T00:11:00.000Z');
  });

  it('keys the event by kind and subject', () => {
    const subjectId = randomUUIDv7();
    const event = revocationIssued(
      {
        kind: 'membership',
        subjectId,
        minVersion: 2,
        reason: 'member_changed',
      },
      now,
      minutes(10),
    );

    expect(event.type).toBe('revocation.issued');
    expect(event.aggregateId).toBe(`membership:${subjectId}`);
    expect(event.payload).toMatchObject({
      kind: 'membership',
      subjectId,
      minVersion: 2,
      reason: 'member_changed',
    });
  });

  it('keeps null as an outright revocation', () => {
    const event = revocationIssued(
      {
        kind: 'session',
        subjectId: randomUUIDv7(),
        minVersion: null,
        reason: 'logout',
      },
      now,
      minutes(10),
    );

    expect(event.payload.minVersion).toBeNull();
  });
});
