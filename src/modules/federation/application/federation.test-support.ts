import type { Clock, UnitOfWork } from '#src/shared/application/ports.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import type { DomainError } from '#src/shared/domain/domain-error.js';
import type {
  FederatedIdentity,
  FederatedIdentityId,
  Provider,
} from '../domain/federated-identity.js';
import {
  ExternalIdentityTakenError,
  FederatedAuthenticationFailedError,
} from '../domain/federation.errors.js';
import type {
  ExternalProfile,
  FederatedIdentityRepository,
  FederatedLoginOutcome,
  OidcProvider,
  OidcSecrets,
  OidcStateStore,
  PendingAuthorization,
  SessionStarter,
  UserAccount,
  UserAccounts,
} from './ports.js';

export const NOW = new Date('2026-11-29T10:00:00Z');
export const clockAt = (now: Date): Clock => ({ now: () => now });
export const passthroughUow: UnitOfWork = {
  run: <T, E>(work: () => Promise<Result<T, E>>) => work(),
};

export class InMemoryFederatedIdentities implements FederatedIdentityRepository {
  readonly rows = new Map<FederatedIdentityId, FederatedIdentity>();
  readonly events: string[] = [];
  /** Simulates losing the unique-index race on insert. */
  failNextInsert = false;
  async findBySubject(provider: Provider, subject: string) {
    return [...this.rows.values()].find(
      (i) => i.provider === provider && i.snapshot.subject === subject,
    );
  }
  async findById(id: FederatedIdentityId) {
    return this.rows.get(id);
  }
  async listByUser(userId: string) {
    return [...this.rows.values()].filter((i) => i.userId === userId);
  }
  async save(identity: FederatedIdentity) {
    if (identity.version === 0 && this.failNextInsert) {
      this.failNextInsert = false;
      throw new ExternalIdentityTakenError();
    }
    this.events.push(...identity.pullEvents().map((e) => e.type));
    identity.markPersisted();
    this.rows.set(identity.id, identity);
  }
  async remove(identity: FederatedIdentity) {
    this.events.push(...identity.pullEvents().map((e) => e.type));
    this.rows.delete(identity.id);
  }
}

export class InMemoryOidcStates implements OidcStateStore {
  readonly rows = new Map<string, PendingAuthorization>();
  async save(state: string, value: PendingAuthorization) {
    this.rows.set(state, value);
  }
  async consume(state: string) {
    const value = this.rows.get(state);
    this.rows.delete(state);
    return value;
  }
}

/** Deterministic: random() → r1, r2, ...; challenge/hash are readable prefixes. */
export function sequentialSecrets(): OidcSecrets {
  let next = 0;
  return {
    random: () => `r${(next += 1)}`,
    challengeOf: (verifier) => `S256(${verifier})`,
    hash: (value) => `sha256(${value})`,
  };
}

export class FakeOidcProvider implements OidcProvider {
  enabled = true;
  /** What the next exchange returns. */
  profile: ExternalProfile | undefined = {
    subject: 'g-1',
    email: 'a@b.co',
    emailVerified: true,
  };
  readonly exchanges: { code: string; codeVerifier: string; nonce: string }[] =
    [];
  authorizationUrl(input: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }) {
    return `https://google.test/auth?state=${input.state}&nonce=${input.nonce}&code_challenge=${input.codeChallenge}`;
  }
  async exchange(input: {
    code: string;
    codeVerifier: string;
    nonce: string;
  }): Promise<Result<ExternalProfile, DomainError>> {
    this.exchanges.push(input);
    return this.profile
      ? ok(this.profile)
      : err(new FederatedAuthenticationFailedError());
  }
}

export class FakeUserAccounts implements UserAccounts {
  readonly accounts = new Map<string, UserAccount>();
  #next = 0;
  add(account: Partial<UserAccount> & { email: string }): UserAccount {
    this.#next += 1;
    const full: UserAccount = {
      userId: `u${this.#next}`,
      emailVerified: true,
      hasPassword: true,
      canAuthenticate: true,
      tokenVersion: 0,
      ...account,
    };
    this.accounts.set(full.userId, full);
    return full;
  }
  async find(by: { email: string } | { userId: string }) {
    if ('userId' in by) return this.accounts.get(by.userId);
    return [...this.accounts.values()].find(
      (a) => a.email.toLowerCase() === by.email.toLowerCase(),
    );
  }
  async registerFederated(email: string) {
    const created = this.add({
      email: email.toLowerCase(),
      hasPassword: false,
    });
    return ok({ userId: created.userId, tokenVersion: created.tokenVersion });
  }
}

export class FakeSessionStarter implements SessionStarter {
  readonly started: Parameters<SessionStarter['start']>[0][] = [];
  readonly mfaUsers = new Set<string>();
  async start(
    input: Parameters<SessionStarter['start']>[0],
  ): Promise<FederatedLoginOutcome> {
    this.started.push(input);
    if (this.mfaUsers.has(input.userId))
      return {
        kind: 'mfa_challenge',
        challengeId: 'challenge-1',
        expiresInSeconds: 300,
      };
    return {
      kind: 'tokens',
      tokens: {
        accessToken: `access:${input.userId}`,
        expiresIn: 600,
        refreshToken: `refresh:${input.userId}`,
        refreshMaxAgeSeconds: 1209600,
      },
    };
  }
}
