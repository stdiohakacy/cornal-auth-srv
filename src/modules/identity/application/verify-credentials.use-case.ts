import { createHash } from 'node:crypto';
import type {
  AuditRecorder,
  Clock,
  UnitOfWork,
} from '#src/shared/application/ports.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import type { ServiceBusyError } from '#src/shared/domain/service-busy.error.js';
import { Email } from '../domain/email.js';
import {
  type AccountLockedError,
  InvalidCredentialsError,
} from '../domain/identity.errors.js';
import type { User, UserId } from '../domain/user.js';
import { recordPasswordFailure } from './login-failures.js';
import type {
  LoginAttemptCounter,
  PasswordHasher,
  UserRepository,
} from './ports.js';

export type VerifiedCredentials = {
  readonly userId: UserId;
  readonly emailVerified: boolean;
  /** Copied into access tokens (`uv`) so a bump revokes every token of the user. */
  readonly tokenVersion: number;
};
export type VerifyCredentialsError =
  InvalidCredentialsError | AccountLockedError | ServiceBusyError;

/**
 * Façade used by the session module's login. Rate limiting already ran (HTTP guard); this adds
 * per-account lockout. Unknown emails cost one dummy Argon2 run so timing does not reveal them.
 */
export class VerifyCredentialsUseCase {
  constructor(
    private readonly users: UserRepository,
    private readonly hasher: PasswordHasher,
    private readonly attempts: LoginAttemptCounter,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly dummyHash: string,
    private readonly audit: AuditRecorder,
  ) {}

  async execute(input: {
    email: string;
    password: string;
  }): Promise<Result<VerifiedCredentials, VerifyCredentialsError>> {
    const now = this.clock.now();
    const email = Email.create(input.email);
    const user = email.ok
      ? await this.users.findByEmail(email.value)
      : undefined;

    if (user) {
      const allowed = user.ensureCanAttemptLogin(now);
      if (!allowed.ok) {
        await this.#recordFailure(user, input.email, 'account_locked');
        return allowed;
      }
    }

    const valid = await this.hasher.verify(
      input.password,
      user?.passwordHash ?? this.dummyHash,
    );
    if (!valid.ok) return valid;
    if (!user || user.passwordHash === null || !valid.value) {
      if (user) {
        const recorded = await recordPasswordFailure(
          { attempts: this.attempts, users: this.users, uow: this.uow },
          user,
          now,
        );
        if (!recorded.ok) return recorded;
      }
      await this.#recordFailure(user, input.email, 'invalid_credentials');
      return err(new InvalidCredentialsError());
    }

    const reset = await this.attempts.reset(user.id);
    if (!reset.ok) return reset;
    if (user.clearExpiredLock(now)) {
      await this.uow.run(async () => {
        await this.users.save(user);
        return ok(undefined);
      });
    }
    return ok({
      userId: user.id,
      emailVerified: user.emailVerifiedAt !== null,
      tokenVersion: user.tokenVersion,
    });
  }

  /** Unknown emails are audited by hash: the log must not become a list of guessed addresses. */
  #recordFailure(
    user: User | undefined,
    rawEmail: string,
    reason: 'invalid_credentials' | 'account_locked',
  ): Promise<void> {
    const normalized = Email.create(rawEmail);
    return this.audit.record({
      action: 'session.login_failed',
      outcome: 'failure',
      subjectUserId: user?.id ?? null,
      metadata: user
        ? { reason }
        : {
            reason,
            emailHash: createHash('sha256')
              .update(
                normalized.ok
                  ? normalized.value.value
                  : rawEmail.trim().toLowerCase(),
              )
              .digest('hex'),
          },
    });
  }
}
