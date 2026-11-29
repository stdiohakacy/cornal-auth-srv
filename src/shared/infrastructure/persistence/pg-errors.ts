import { QueryFailedError } from 'typeorm';

const UNIQUE_VIOLATION = '23505';
const FOREIGN_KEY_VIOLATION = '23503';

type PgDriverError = { readonly code?: unknown; readonly constraint?: unknown };

function isPgError(error: unknown, code: string, constraint?: string): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const driverError: PgDriverError = error.driverError;
  if (driverError.code !== code) return false;
  return constraint === undefined || driverError.constraint === constraint;
}

/** True for a PostgreSQL unique violation, optionally on one named constraint. */
export const isUniqueViolation = (
  error: unknown,
  constraint?: string,
): boolean => isPgError(error, UNIQUE_VIOLATION, constraint);

/** True for a PostgreSQL foreign-key violation, optionally on one named constraint. */
export const isForeignKeyViolation = (
  error: unknown,
  constraint?: string,
): boolean => isPgError(error, FOREIGN_KEY_VIOLATION, constraint);

/** Socket-level failures reaching PostgreSQL (or PgBouncer). */
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
]);
/** SQLSTATE classes 08 (connection exception), 57P0x (shutdown / starting up), 53300 (too many connections). */
const OUTAGE_SQLSTATE = /^(08\d{3}|57P0[1-4]|53300)$/;
const OUTAGE_MESSAGE =
  /Connection terminated|timeout exceeded when trying to connect|Connection ended/i;

function looksUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code: unknown = 'code' in error ? error.code : undefined;
  if (
    typeof code === 'string' &&
    (NETWORK_CODES.has(code) || OUTAGE_SQLSTATE.test(code))
  )
    return true;
  return OUTAGE_MESSAGE.test(error.message);
}

/**
 * True when the database could not be reached or is shutting down / starting up: a temporary
 * outage (→ 503 + Retry-After), not a bug. Query and constraint errors stay false.
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  if (error instanceof QueryFailedError) {
    const driverError: unknown = error.driverError;
    return looksUnavailable(driverError) || looksUnavailable(error);
  }
  if (looksUnavailable(error)) return true;
  // TypeORM sometimes wraps the driver error once
  return (
    error instanceof Error &&
    error.cause !== undefined &&
    looksUnavailable(error.cause)
  );
}
