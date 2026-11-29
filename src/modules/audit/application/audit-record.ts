import { isIP } from 'node:net';
import { err, ok, type Result } from '#src/shared/domain/result.js';

export type AuditOutcome = 'success' | 'failure';

/** One `audit_logs` row. */
export type AuditRow = {
  readonly id: string;
  readonly occurredAt: Date;
  readonly orgId: string | null;
  readonly actorUserId: string | null;
  readonly subjectUserId: string | null;
  readonly action: string;
  readonly outcome: AuditOutcome;
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly requestId: string | null;
  readonly metadata: Record<string, unknown>;
};

const PREFIX = 'audit.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Events that record something that went wrong even though the code path "succeeded". */
const FAILURES = new Set([
  'session.login_failed',
  'session.refresh_reuse_detected',
]);
const MAX_TEXT = 512;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const uuidOr = (value: unknown): string | null =>
  typeof value === 'string' && UUID.test(value) ? value : null;
const textOr = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value.slice(0, MAX_TEXT) : null;

function occurredAtOf(event: Json, createdAt: unknown): Date | undefined {
  const fromEvent =
    typeof event['occurredAt'] === 'string'
      ? new Date(event['occurredAt'])
      : undefined;
  if (fromEvent && !Number.isNaN(fromEvent.getTime())) return fromEvent;
  return typeof createdAt === 'number' ? new Date(createdAt) : undefined;
}

/**
 * Envelope from the JetStream transport → row. The payload is a domain event (or an
 * AuditRecorder entry of the same shape). Subject: `payload.userId`, else the aggregate id of a
 * User event. Org: `payload.orgId`. Everything else in the payload is metadata. Request context
 * comes from the outbox headers. Untrusted values that would break the batch insert (ip, ids)
 * become null instead.
 */
export function toAuditRow(envelope: unknown): Result<AuditRow, 'malformed'> {
  if (!isObject(envelope)) return err('malformed');
  const { id, topic, headers, payload: event, createdAt } = envelope;
  if (
    typeof id !== 'string' ||
    !UUID.test(id) ||
    typeof topic !== 'string' ||
    !topic.startsWith(PREFIX) ||
    topic.length === PREFIX.length ||
    !isObject(event)
  )
    return err('malformed');
  const occurredAt = occurredAtOf(event, createdAt);
  if (occurredAt === undefined) return err('malformed');

  const action = topic.slice(PREFIX.length);
  const data = isObject(event['payload']) ? event['payload'] : {};
  const { userId, orgId, ...rest } = data;
  const aggregateType =
    typeof event['aggregateType'] === 'string' ? event['aggregateType'] : null;
  const aggregateId =
    typeof event['aggregateId'] === 'string' ? event['aggregateId'] : null;
  const declared = event['outcome'];
  const meta = isObject(headers) ? headers : {};
  const ip = textOr(meta['x-ip']);

  return ok({
    id,
    occurredAt,
    orgId: uuidOr(orgId),
    actorUserId: uuidOr(meta['x-actor-id']),
    subjectUserId:
      uuidOr(userId) ?? (aggregateType === 'User' ? uuidOr(aggregateId) : null),
    action,
    outcome:
      declared === 'success' || declared === 'failure'
        ? declared
        : FAILURES.has(action)
          ? 'failure'
          : 'success',
    ip: ip !== null && isIP(ip) !== 0 ? ip : null,
    userAgent: textOr(meta['x-user-agent']),
    requestId: textOr(meta['x-request-id']),
    metadata: {
      ...rest,
      ...(aggregateType !== null && aggregateType !== 'User'
        ? { aggregateType, aggregateId }
        : {}),
    },
  });
}
