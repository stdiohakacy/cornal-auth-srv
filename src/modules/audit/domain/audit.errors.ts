import { AuditErrorCode } from '#src/contracts/error-codes.js';
import { DomainError } from '#src/shared/domain/domain-error.js';

/** The page cursor was not one we issued (tampered, truncated, from another version). */
export class InvalidCursorError extends DomainError<
  typeof AuditErrorCode.InvalidCursor
> {
  readonly code = AuditErrorCode.InvalidCursor;
  constructor() {
    super('The page cursor is invalid');
  }
}
