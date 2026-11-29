import type { DomainError } from '#src/shared/domain/domain-error.js';
import type { Result } from '#src/shared/domain/result.js';
import type {
  FederatedIdentity,
  FederatedIdentityId,
  Provider,
} from '../domain/federated-identity.js';

export const FEDERATED_IDENTITY_REPOSITORY = Symbol(
  'FEDERATED_IDENTITY_REPOSITORY',
);
export interface FederatedIdentityRepository {
  findBySubject(
    provider: Provider,
    subject: string,
  ): Promise<FederatedIdentity | undefined>;
  findById(id: FederatedIdentityId): Promise<FederatedIdentity | undefined>;
  /** Oldest first. */
  listByUser(userId: string): Promise<FederatedIdentity[]>;
  /** Insert or profile update. Throws ExternalIdentityTakenError on a duplicate `(provider, subject)`. */
  save(identity: FederatedIdentity): Promise<void>;
  remove(identity: FederatedIdentity): Promise<void>;
}

export type OidcIntent =
  | { readonly kind: 'login' }
  | { readonly kind: 'link'; readonly userId: string };

/** What the callback needs back; keyed by `state`, bound to the browser by `bindingHash`. */
export type PendingAuthorization = {
  readonly nonce: string;
  readonly codeVerifier: string;
  /** sha256 of the `cornal_oidc` cookie value. */
  readonly bindingHash: string;
  readonly intent: OidcIntent;
};

export const OIDC_STATES = Symbol('OIDC_STATES');
export interface OidcStateStore {
  save(
    state: string,
    value: PendingAuthorization,
    ttlMs: number,
  ): Promise<void>;
  /** Atomic get-and-delete: a state works once, even if the callback fails afterwards. */
  consume(state: string): Promise<PendingAuthorization | undefined>;
}

export type ExternalProfile = {
  readonly subject: string;
  readonly email: string | null;
  /** True only when the provider says so explicitly. */
  readonly emailVerified: boolean;
};

export const OIDC_PROVIDER = Symbol('OIDC_PROVIDER');
export interface OidcProvider {
  readonly enabled: boolean;
  authorizationUrl(input: {
    state: string;
    nonce: string;
    codeChallenge: string;
  }): string;
  /** Code → verified id_token → profile. Every failure is the same error (no detail to the browser). */
  exchange(input: {
    code: string;
    codeVerifier: string;
    nonce: string;
  }): Promise<Result<ExternalProfile, DomainError>>;
}

export const OIDC_SECRETS = Symbol('OIDC_SECRETS');
export interface OidcSecrets {
  /** 32 random bytes, base64url (state, nonce, PKCE verifier, cookie binding). */
  random(): string;
  /** PKCE S256. */
  challengeOf(verifier: string): string;
  /** sha256 hex. */
  hash(value: string): string;
}

/** The identity module, seen from federation (adapted from its façades in federation-core.module.ts). */
export type UserAccount = {
  readonly userId: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly hasPassword: boolean;
  readonly canAuthenticate: boolean;
  readonly tokenVersion: number;
};

export const USER_ACCOUNTS = Symbol('USER_ACCOUNTS');
export interface UserAccounts {
  find(
    by: { readonly email: string } | { readonly userId: string },
  ): Promise<UserAccount | undefined>;
  /** Social-only, email already verified by the provider. Joins the caller's transaction. */
  registerFederated(
    email: string,
  ): Promise<Result<{ userId: string; tokenVersion: number }, DomainError>>;
}

export type SessionTokens = {
  readonly accessToken: string;
  readonly expiresIn: number;
  readonly refreshToken: string;
  readonly refreshMaxAgeSeconds: number;
};

export type FederatedLoginOutcome =
  | { readonly kind: 'tokens'; readonly tokens: SessionTokens }
  | {
      readonly kind: 'mfa_challenge';
      readonly challengeId: string;
      readonly expiresInSeconds: number;
    };

/** The session module (StartAuthenticatedSessionUseCase): tokens, or an MFA challenge. */
export const SESSION_STARTER = Symbol('SESSION_STARTER');
export interface SessionStarter {
  start(input: {
    readonly userId: string;
    readonly tokenVersion: number;
    readonly amr: readonly string[];
    readonly ip: string | null;
    readonly userAgent: string | null;
  }): Promise<FederatedLoginOutcome>;
}
