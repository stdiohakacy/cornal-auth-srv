import type { Clock, UnitOfWork } from '#src/shared/application/ports.js';
import { DomainError } from '#src/shared/domain/domain-error.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import { ConcurrencyConflictError } from '#src/shared/domain/concurrency-conflict.error.js';
import type { Session, SessionId } from '../domain/session.js';
import type {
  AccessClaims,
  AccessTokenService,
  CredentialsVerifier,
  MfaChallenge,
  MfaChallengeStore,
  OrgContext,
  OrgContextReader,
  RefreshTokenFactory,
  SecondFactor,
  SessionRepository,
  UserAuthStateReader,
  VerifiedUser,
} from './ports.js';
import { SessionIssuer } from './session-issuer.js';

/** Test doubles for session use cases. Imported by *.spec.ts only. */
export const NOW = new Date('2026-11-27T10:00:00Z');
export const clockAt = (date: Date): Clock => ({ now: () => date });
export const passthroughUow: UnitOfWork = {
  run: <T, E>(work: () => Promise<Result<T, E>>) => work(),
};
export const TTL = { idleSeconds: 14 * 86_400, absoluteSeconds: 30 * 86_400 };

export class InMemorySessionRepository implements SessionRepository {
  readonly rows = new Map<SessionId, Session>();
  saves = 0;
  /** Simulates losing an optimistic-version race on the next save. */
  conflictOnNextSave = false;
  async findById(id: SessionId) {
    return this.rows.get(id);
  }
  async lastActiveOrgOf(userId: string) {
    const withOrg = [...this.rows.values()]
      .filter((s) => s.userId === userId && s.snapshot.activeOrgId !== null)
      .sort(
        (a, b) =>
          b.snapshot.lastActiveAt.getTime() - a.snapshot.lastActiveAt.getTime(),
      );
    return withOrg[0]?.snapshot.activeOrgId ?? null;
  }
  async listActiveByUser(userId: string, now: Date) {
    return [...this.rows.values()]
      .filter((s) => s.userId === userId && s.isActive(now))
      .sort(
        (a, b) =>
          b.snapshot.lastActiveAt.getTime() - a.snapshot.lastActiveAt.getTime(),
      );
  }
  async save(session: Session) {
    if (this.conflictOnNextSave) {
      this.conflictOnNextSave = false;
      throw new ConcurrencyConflictError('Session', session.id);
    }
    this.saves += 1;
    session.markPersisted();
    this.rows.set(session.id, session);
  }
}

export function sequentialRefreshTokens(): RefreshTokenFactory {
  let n = 0;
  return {
    newSecret: () => {
      n += 1;
      return { secret: `secret-${n}`, hash: `hash:secret-${n}` };
    },
    format: (sessionId, secret) => `${sessionId}.${secret}`,
    parse: (raw) => {
      const [sid, secret] = raw.split('.');
      return sid && secret
        ? { sessionId: sid as SessionId, hash: `hash:${secret}` }
        : undefined;
    },
  };
}

export function fakeAccessTokens() {
  const issued: AccessClaims[] = [];
  const service: AccessTokenService = {
    issue: async (claims) => {
      issued.push(claims);
      return { token: `access:${claims.sid}:${claims.uv}`, expiresIn: 600 };
    },
    verify: async () => undefined,
  };
  return { service, issued };
}

class FakeInvalidCredentials extends DomainError<'IDENTITY.INVALID_CREDENTIALS'> {
  readonly code = 'IDENTITY.INVALID_CREDENTIALS' as const;
}

export class FakeCredentials implements CredentialsVerifier<FakeInvalidCredentials> {
  readonly users = new Map<string, { password: string; user: VerifiedUser }>();
  async verify(input: {
    email: string;
    password: string;
  }): Promise<Result<VerifiedUser, FakeInvalidCredentials>> {
    const entry = this.users.get(input.email);
    return entry && entry.password === input.password
      ? ok(entry.user)
      : err(new FakeInvalidCredentials('Invalid email or password'));
  }
}

export class FakeAuthState implements UserAuthStateReader {
  readonly states = new Map<
    string,
    { tokenVersion: number; canAuthenticate: boolean }
  >();
  async get(userId: string) {
    return this.states.get(userId);
  }
}

/** A member context as the organization façade would return it. */
export const ORG_CONTEXT: OrgContext = {
  orgId: 'org-1',
  membershipId: 'm-1',
  mv: 1,
  ov: 0,
  pcv: 1,
  pbits: 'AQ',
  mfaRequired: false,
};

export class FakeOrgContexts implements OrgContextReader {
  readonly contexts = new Map<string, OrgContext>();
  readonly defaults = new Map<string, OrgContext>();
  async contextFor(userId: string, orgId: string) {
    return this.contexts.get(`${userId}:${orgId}`);
  }
  async defaultFor(userId: string, preferredOrgId: string | null) {
    const preferred =
      preferredOrgId === null
        ? undefined
        : this.contexts.get(`${userId}:${preferredOrgId}`);
    return preferred ?? this.defaults.get(userId);
  }
}

class FakeInvalidMfaCode extends DomainError<'MFA.INVALID_CODE'> {
  readonly code = 'MFA.INVALID_CODE' as const;
}

/** Enrolled users accept `code === '123456'` or `recoveryCode === 'rec'`; every success is counted. */
export class FakeSecondFactor implements SecondFactor {
  readonly enrolled = new Set<string>();
  verified = 0;
  async isEnrolled(userId: string) {
    return this.enrolled.has(userId);
  }
  async verify(input: {
    userId: string;
    code?: string | undefined;
    recoveryCode?: string | undefined;
  }) {
    if (input.code === '123456') {
      this.verified += 1;
      return ok({ method: 'totp' as const });
    }
    if (input.recoveryCode === 'rec') {
      this.verified += 1;
      return ok({ method: 'recovery' as const });
    }
    return err(new FakeInvalidMfaCode('bad code'));
  }
}

/** Same semantics as the Redis store: attempt counted first, 5 max, fingerprint-bound. */
export class InMemoryMfaChallenges implements MfaChallengeStore {
  readonly rows = new Map<
    string,
    MfaChallenge & { fingerprint: string; attempts: number }
  >();
  #next = 0;
  async create(input: MfaChallenge & { fingerprint: string }) {
    this.#next += 1;
    const challengeId = `challenge-${this.#next}`;
    this.rows.set(challengeId, { ...input, attempts: 0 });
    return { challengeId, expiresInSeconds: 300 };
  }
  async attempt(challengeId: string, fingerprint: string) {
    const row = this.rows.get(challengeId);
    if (!row) return undefined;
    row.attempts += 1;
    if (row.attempts > 5) {
      this.rows.delete(challengeId);
      return undefined;
    }
    if (row.fingerprint !== fingerprint) return undefined;
    return { userId: row.userId, tokenVersion: row.tokenVersion, amr: row.amr };
  }
  async consume(challengeId: string) {
    this.rows.delete(challengeId);
  }
}

/** A SessionIssuer on the shared fakes: sequential refresh secrets, passthrough UoW, NOW, TTL. */
export function sessionIssuer(deps: {
  readonly sessions: SessionRepository;
  readonly orgs: OrgContextReader;
  readonly accessTokens: AccessTokenService;
}): SessionIssuer {
  return new SessionIssuer(
    deps.sessions,
    sequentialRefreshTokens(),
    deps.accessTokens,
    deps.orgs,
    passthroughUow,
    clockAt(NOW),
    TTL,
  );
}
