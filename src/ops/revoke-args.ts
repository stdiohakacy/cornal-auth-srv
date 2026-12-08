import { err, ok, type Result } from '#src/shared/domain/result.js';

export type RevokeArgs =
  | {
      readonly mode: 'user' | 'org';
      readonly id: string;
      readonly dryRun: boolean;
    }
  | { readonly mode: 'all-sessions'; readonly dryRun: boolean };

export const REVOKE_USAGE = `usage: pnpm ops:revoke -- (--user <uuid> | --org <uuid> | --all-sessions) [--dry-run]
  --user <uuid>     revoke every session and access token of one user
  --org <uuid>      make every token scoped to one organization stale (epoch bump)
  --all-sessions    revoke every live session (mass logout, e.g. leaked refresh tokens)
  --dry-run         count what would be revoked, change nothing`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseRevokeArgs(
  argv: readonly string[],
): Result<RevokeArgs, string> {
  const dryRun = argv.includes('--dry-run');
  const rest = argv.filter((arg) => arg !== '--dry-run');
  if (rest.length === 1 && rest[0] === '--all-sessions')
    return ok({ mode: 'all-sessions', dryRun });
  if (rest.length === 2 && (rest[0] === '--user' || rest[0] === '--org')) {
    const id = rest[1] ?? '';
    if (!UUID.test(id)) return err(`${rest[0]} needs a UUID\n${REVOKE_USAGE}`);
    return ok({ mode: rest[0] === '--user' ? 'user' : 'org', id, dryRun });
  }
  return err(REVOKE_USAGE);
}
