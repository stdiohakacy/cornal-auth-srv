import { ServiceBusyError } from '#src/shared/domain/service-busy.error.js';

/**
 * For Redis-only state with no fallback (MFA challenges, OIDC state): a connection or command
 * failure is a temporary outage → 503 + Retry-After, not a 500.
 */
export async function orUnavailable<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch {
    throw new ServiceBusyError(1);
  }
}
