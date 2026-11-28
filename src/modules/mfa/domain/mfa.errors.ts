import { MfaErrorCode } from '#src/contracts/error-codes.js';
import { DomainError } from '#src/shared/domain/domain-error.js';

/** A confirmed TOTP factor already exists; disable it first (Phase 8b). */
export class MfaAlreadyEnrolledError extends DomainError<
  typeof MfaErrorCode.AlreadyEnrolled
> {
  readonly code = MfaErrorCode.AlreadyEnrolled;
  constructor() {
    super('A TOTP factor is already enabled');
  }
}

/** No factor in the state the operation needs (pending for confirm, confirmed for verify). */
export class MfaNotEnrolledError extends DomainError<
  typeof MfaErrorCode.NotEnrolled
> {
  readonly code = MfaErrorCode.NotEnrolled;
  constructor() {
    super('No TOTP factor to use');
  }
}

/** Wrong, expired or already used code (TOTP or recovery). One message for all. */
export class MfaInvalidCodeError extends DomainError<
  typeof MfaErrorCode.InvalidCode
> {
  readonly code = MfaErrorCode.InvalidCode;
  constructor() {
    super('The code is invalid or has already been used');
  }
}
