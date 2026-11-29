import { err, ok, type Result } from '#src/shared/domain/result.js';
import { InvalidCursorError } from '../domain/audit.errors.js';
import type { AuditKeyset } from './ports.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Opaque to clients: base64url of `{ t, id }`, the last row of the previous page. */
export const encodeCursor = (at: AuditKeyset): string =>
  Buffer.from(
    JSON.stringify({ t: at.occurredAt.toISOString(), id: at.id }),
  ).toString('base64url');

export function decodeCursor(
  raw: string,
): Result<AuditKeyset, InvalidCursorError> {
  if (!BASE64URL.test(raw)) return err(new InvalidCursorError());
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return err(new InvalidCursorError());
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== 2 ||
    !('t' in parsed) ||
    !('id' in parsed) ||
    typeof parsed.t !== 'string' ||
    typeof parsed.id !== 'string' ||
    !UUID.test(parsed.id)
  )
    return err(new InvalidCursorError());
  const occurredAt = new Date(parsed.t);
  if (Number.isNaN(occurredAt.getTime())) return err(new InvalidCursorError());
  return ok({ occurredAt, id: parsed.id });
}
