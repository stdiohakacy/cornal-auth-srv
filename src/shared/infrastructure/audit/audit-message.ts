import type { RequestMeta } from '../request-context/request-context.js';

/** Audit copies travel under `audit.<action>`; the outbox routes them to NATS JetStream. */
export const AUDIT_TOPIC_PREFIX = 'audit.';

export const auditTopic = (action: string): string =>
  `${AUDIT_TOPIC_PREFIX}${action}`;

export const routeOf = (message: { topic: string }): 'nats' | 'local' =>
  message.topic.startsWith(AUDIT_TOPIC_PREFIX) ? 'nats' : 'local';

const MAX_USER_AGENT = 512;
// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/g;

/** Request metadata for outbox headers (the audit row's ip, user agent, request id and actor). */
export function auditHeaders(
  meta: RequestMeta | undefined,
): Record<string, string> {
  if (meta === undefined) return {};
  const userAgent = meta.userAgent
    ?.replace(CONTROL, '')
    .slice(0, MAX_USER_AGENT);
  return {
    'x-request-id': meta.requestId,
    ...(meta.actorId ? { 'x-actor-id': meta.actorId } : {}),
    ...(meta.ip ? { 'x-ip': meta.ip } : {}),
    ...(userAgent ? { 'x-user-agent': userAgent } : {}),
  };
}
