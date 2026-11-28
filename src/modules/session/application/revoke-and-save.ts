import type { RevocationIssuer } from '#src/shared/application/ports.js';
import type { RevokeReason, Session } from '../domain/session.js';
import type { SessionRepository } from './ports.js';

/** Revokes and saves; a session revoked just now also gets its outright revocation entry. */
export async function revokeAndSave(
  session: Session,
  reason: RevokeReason,
  now: Date,
  deps: { sessions: SessionRepository; revocations: RevocationIssuer },
): Promise<void> {
  if (session.revoke(reason, now))
    await issueSessionRevocation(deps.revocations, session, reason);
  await deps.sessions.save(session);
}

export function issueSessionRevocation(
  revocations: RevocationIssuer,
  session: Session,
  reason: RevokeReason,
): Promise<void> {
  return revocations.issue({
    kind: 'session',
    subjectId: session.id,
    minVersion: null,
    reason,
  });
}
