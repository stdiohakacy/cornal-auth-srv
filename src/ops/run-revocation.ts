import type { Type } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { RevokeUserTokensUseCase } from '#src/modules/identity/application/revoke-user-tokens.use-case.js';
import { RevokeOrgTokensUseCase } from '#src/modules/organization/application/revoke-org-tokens.use-case.js';
import { RevokeAllSessionsUseCase } from '#src/modules/session/application/revoke-all-sessions.use-case.js';
import type { RevokeArgs } from './revoke-args.js';

export type RevocationReport = {
  readonly sessions: number;
  readonly users: number;
  readonly orgs: number;
  readonly dryRun: boolean;
};

type Container = { get<T>(type: Type<T> | symbol): T };

const BATCH = 1000;
/** Same "live" definition as SessionRepository.listActiveByUser. */
const LIVE = `revoked_at IS NULL AND idle_expires_at > now() AND absolute_expires_at > now()`;

/**
 * Mass revocation (runbook docs/ops/runbooks/mass-revocation.md). Writes only through the
 * modules' use cases: each change commits with its revocation and outbox rows, and the fleet's
 * workers fan the revocations out to every agent (< 5 s). This process never relays.
 */
export async function runRevocation(
  app: Container,
  args: RevokeArgs,
): Promise<RevocationReport> {
  const db = app.get(DataSource);
  const liveOf = async (userId: string): Promise<number> =>
    (
      (await db.query(
        `SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND ${LIVE}`,
        [userId],
      )) as { n: number }[]
    )[0]?.n ?? 0;

  if (args.mode === 'org') {
    if (args.dryRun) {
      const rows: unknown[] = await db.query(
        'SELECT 1 FROM organizations WHERE id = $1',
        [args.id],
      );
      return { sessions: 0, users: 0, orgs: rows.length, dryRun: true };
    }
    const outcome = await app
      .get(RevokeOrgTokensUseCase)
      .execute({ orgId: args.id, reason: 'mass_revocation' });
    return {
      sessions: 0,
      users: 0,
      orgs: outcome.found ? 1 : 0,
      dryRun: false,
    };
  }

  if (args.mode === 'user') {
    const sessions = await liveOf(args.id);
    if (!args.dryRun) await revokeUser(app, args.id);
    return { sessions, users: 1, orgs: 0, dryRun: args.dryRun };
  }

  if (args.dryRun) {
    const [{ sessions, users }]: [{ sessions: number; users: number }] =
      await db.query(
        `SELECT count(*)::int AS sessions, count(DISTINCT user_id)::int AS users FROM sessions WHERE ${LIVE}`,
      );
    return { sessions, users, orgs: 0, dryRun: true };
  }
  let sessions = 0;
  let users = 0;
  const done = new Set<string>();
  for (;;) {
    const batch = (
      (await db.query(
        `SELECT DISTINCT user_id FROM sessions WHERE ${LIVE} LIMIT ${BATCH}`,
      )) as { user_id: string }[]
    )
      .map((row) => row.user_id)
      .filter((id) => !done.has(id)); // never loop on a user whose sessions could not be revoked
    if (batch.length === 0) break;
    for (const userId of batch) {
      done.add(userId);
      const result = await app
        .get(RevokeAllSessionsUseCase)
        .execute({ userId, reason: 'admin' });
      if (result.ok && result.value.revoked > 0) {
        sessions += result.value.revoked;
        users += 1;
      }
    }
  }
  return { sessions, users, orgs: 0, dryRun: false };
}

/** Every session, then every access token (token_version++ and a `user` revocation). */
async function revokeUser(app: Container, userId: string): Promise<void> {
  await app.get(RevokeAllSessionsUseCase).execute({ userId, reason: 'admin' });
  await app
    .get(RevokeUserTokensUseCase)
    .execute({ userId, reason: 'mass_revocation' });
}
