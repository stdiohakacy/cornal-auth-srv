import { FederationErrorCode } from '#src/contracts/error-codes.js';
import { DomainError } from '#src/shared/domain/domain-error.js';

/** Provider not configured on this deployment (no client id). */
export class ProviderDisabledError extends DomainError<
  typeof FederationErrorCode.ProviderDisabled
> {
  readonly code = FederationErrorCode.ProviderDisabled;
  constructor() {
    super('Sign-in with this provider is not enabled');
  }
}

/** Unknown, expired, replayed or foreign-browser `state`. */
export class OidcStateInvalidError extends DomainError<
  typeof FederationErrorCode.StateInvalid
> {
  readonly code = FederationErrorCode.StateInvalid;
  constructor() {
    super('The sign-in attempt is invalid or has expired; start again');
  }
}

/** Provider refused, code exchange or id_token check failed, or the account cannot sign in. One message for all. */
export class FederatedAuthenticationFailedError extends DomainError<
  typeof FederationErrorCode.AuthenticationFailed
> {
  readonly code = FederationErrorCode.AuthenticationFailed;
  constructor() {
    super('Sign-in with the provider failed');
  }
}

/** No account matches and the provider email is not verified: no account is created. */
export class FederatedEmailUnverifiedError extends DomainError<
  typeof FederationErrorCode.EmailUnverified
> {
  readonly code = FederationErrorCode.EmailUnverified;
  constructor() {
    super('The provider has not verified this email address');
  }
}

/** Rule 3: email matches but one side is unverified, so no automatic link. */
export class FederatedAccountExistsError extends DomainError<
  typeof FederationErrorCode.AccountExists
> {
  readonly code = FederationErrorCode.AccountExists;
  constructor() {
    super(
      'An account with this email already exists; sign in and link it from settings',
    );
  }
}

/** The `(provider, subject)` pair belongs to another user (also thrown by the repository on a unique violation). */
export class ExternalIdentityTakenError extends DomainError<
  typeof FederationErrorCode.IdentityTaken
> {
  readonly code = FederationErrorCode.IdentityTaken;
  constructor() {
    super('This provider account is already linked to another user');
  }
}

/** One identity per provider per user. */
export class AlreadyLinkedError extends DomainError<
  typeof FederationErrorCode.AlreadyLinked
> {
  readonly code = FederationErrorCode.AlreadyLinked;
  constructor() {
    super('A Google account is already linked');
  }
}

/** Step-up for linking: the session's sign-in is too old. */
export class ReauthRequiredError extends DomainError<
  typeof FederationErrorCode.ReauthRequired
> {
  readonly code = FederationErrorCode.ReauthRequired;
  constructor() {
    super('Sign in again to continue');
  }
}

/** Rule 4: unlinking would leave no password and no other identity. */
export class LastLoginMethodError extends DomainError<
  typeof FederationErrorCode.LastLoginMethod
> {
  readonly code = FederationErrorCode.LastLoginMethod;
  constructor() {
    super('This is your only way to sign in');
  }
}

/** Unknown id or owned by another user (same answer). */
export class IdentityNotFoundError extends DomainError<
  typeof FederationErrorCode.IdentityNotFound
> {
  readonly code = FederationErrorCode.IdentityNotFound;
  constructor() {
    super('Linked identity not found');
  }
}
