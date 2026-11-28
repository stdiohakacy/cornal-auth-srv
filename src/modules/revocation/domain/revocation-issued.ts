import {
  createEvent,
  type DomainEvent,
} from '#src/shared/domain/domain-event.js';
import type {
  RevocationKind,
  RevocationRequest,
} from '#src/shared/domain/revocation.js';
import { REVOCATION_POLICY } from './revocation-policy.js';

export const REVOCATION_ISSUED = 'revocation.issued';

export type RevocationIssuedPayload = {
  readonly kind: RevocationKind;
  readonly subjectId: string;
  readonly minVersion: number | null;
  readonly reason: string;
  /** ISO time after which every token the entry targets has expired anyway. */
  readonly expiresAt: string;
};

export type RevocationIssued = DomainEvent<
  typeof REVOCATION_ISSUED,
  RevocationIssuedPayload
>;

/** Keyed by `kind:subject`, so the outbox delivers one subject's revocations in order. */
export function revocationIssued(
  request: RevocationRequest,
  now: Date,
  accessTtlMs: number,
): RevocationIssued {
  const expiresAt = new Date(
    now.getTime() + accessTtlMs + REVOCATION_POLICY.expiryLeewayMs,
  );
  return createEvent({
    type: REVOCATION_ISSUED,
    aggregateType: 'Revocation',
    aggregateId: `${request.kind}:${request.subjectId}`,
    payload: {
      kind: request.kind,
      subjectId: request.subjectId,
      minVersion: request.minVersion,
      reason: request.reason,
      expiresAt: expiresAt.toISOString(),
    },
    occurredAt: now,
  });
}
