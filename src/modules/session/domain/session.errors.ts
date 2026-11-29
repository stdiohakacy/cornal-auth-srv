import {
  MfaErrorCode,
  OrgErrorCode,
  SessionErrorCode,
} from '#src/contracts/error-codes.js';
import { DomainError } from '#src/shared/domain/domain-error.js';

/** Unknown, expired, revoked or reused credentials. One message for all: reveal nothing. */
export class SessionInvalidError extends DomainError<
  typeof SessionErrorCode.Invalid
> {
  readonly code = SessionErrorCode.Invalid;
  constructor() {
    super('Session is invalid or expired');
  }
}

/** Another request rotated this refresh token a moment ago (e.g. two tabs). Retry with the newer one. */
export class RefreshConflictError extends DomainError<
  typeof SessionErrorCode.RefreshConflict
> {
  readonly code = SessionErrorCode.RefreshConflict;
  constructor() {
    super('Refresh token was just rotated by another request');
  }
}

/** Unknown, inactive, or someone else's session: indistinguishable on purpose. */
export class SessionNotFoundError extends DomainError<
  typeof SessionErrorCode.NotFound
> {
  readonly code = SessionErrorCode.NotFound;
  constructor() {
    super('Session not found');
  }
}

/** Switching to an organization the user is not an active member of. */
export class OrgNotMemberError extends DomainError<
  typeof OrgErrorCode.NotMember
> {
  readonly code = OrgErrorCode.NotMember;
  constructor() {
    super('You are not an active member of this organization');
  }
}

/** The organization requires MFA and this session did not use a second factor. */
export class OrgMfaRequiredError extends DomainError<
  typeof OrgErrorCode.MfaRequired
> {
  readonly code = OrgErrorCode.MfaRequired;
  constructor() {
    super('This organization requires multi-factor authentication');
  }
}

/** Unknown, expired, exhausted, used, from another device, or voided by a password change. */
export class MfaChallengeInvalidError extends DomainError<
  typeof MfaErrorCode.ChallengeInvalid
> {
  readonly code = MfaErrorCode.ChallengeInvalid;
  constructor() {
    super('The sign-in challenge is invalid or has expired; sign in again');
  }
}
