import { seconds } from '#src/shared/domain/duration.js';

/** Past this, the agent no longer guarantees revocation within 5s (SD §1.3). */
export const FEED_STALE_AFTER_MS = seconds(30);

/**
 * Canonical form for prefix matching: no query or fragment, percent-decoded, slashes merged,
 * lowercase. Deliberately broad, so a spelling trick makes a path more likely to fail closed.
 */
export function normalizePath(rawPath: string): string {
  const path = rawPath.split(/[?#]/, 1)[0] ?? '';
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    decoded = path; // malformed escape: match on the raw spelling
  }
  return decoded.replace(/\/{2,}/g, '/').toLowerCase();
}

const normalizePrefix = (prefix: string): string =>
  normalizePath(prefix).replace(/\/+$/, '');

/** Segment-boundary match: `/admin` covers `/admin` and `/admin/x`, not `/administrator`. */
export function isFailClosed(
  path: string,
  prefixes: readonly string[],
): boolean {
  const normalized = normalizePath(path);
  return prefixes.some((raw) => {
    const prefix = normalizePrefix(raw);
    return (
      prefix !== '' &&
      (normalized === prefix || normalized.startsWith(`${prefix}/`))
    );
  });
}
