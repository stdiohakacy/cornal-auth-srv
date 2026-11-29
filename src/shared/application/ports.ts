import type { Result } from '../domain/result.js';
import type { RevocationRequest } from '../domain/revocation.js';

/**
 * Generic repository contract. Module ports extend it with intention-revealing finders.
 * Returns `undefined` for "not found" (no Option library, no null).
 */
export interface RepositoryPort<TAggregate, TId extends string> {
  findById(id: TId): Promise<TAggregate | undefined>;
  save(aggregate: TAggregate): Promise<void>;
}

/** Domain <-> persistence translation. `toDomain` must reconstitute (never raise events). */
export interface Mapper<TDomain, TRecord> {
  toDomain(record: TRecord): TDomain;
  toPersistence(domain: TDomain): TRecord;
}

export const UNIT_OF_WORK = Symbol('UNIT_OF_WORK');

/**
 * Runs `work` in one DB transaction. Commits on `ok`, rolls back on `err` or throw.
 * Events of every aggregate saved inside `work` are written to the outbox before COMMIT.
 */
export interface UnitOfWork {
  run<T, E>(work: () => Promise<Result<T, E>>): Promise<Result<T, E>>;
}

export const CLOCK = Symbol('CLOCK');
export interface Clock {
  now(): Date;
}

/** An audit entry for something no aggregate records (a failed login). */
export type AuditEntry = {
  readonly action: string;
  readonly outcome: 'success' | 'failure';
  readonly subjectUserId?: string | null;
  readonly orgId?: string | null;
  readonly metadata?: Readonly<
    Record<string, string | number | boolean | null>
  >;
};

export const AUDIT_RECORDER = Symbol('AUDIT_RECORDER');
/**
 * Writes an audit message straight to the outbox (its own short write, outside any transaction).
 * Never throws: an answer to the user must not depend on audit storage.
 */
export interface AuditRecorder {
  record(entry: AuditEntry): Promise<void>;
}

export const REVOCATION_ISSUER = Symbol('REVOCATION_ISSUER');
/**
 * Records a version-based revocation and its `revocation.issued` outbox message. Call it inside
 * `uow.run()` only, so it commits (or rolls back) with the change that caused it.
 */
export interface RevocationIssuer {
  issue(request: RevocationRequest): Promise<void>;
}
