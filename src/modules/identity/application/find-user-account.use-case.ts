import type { Clock } from '#src/shared/application/ports.js';
import { Email } from '../domain/email.js';
import type { User, UserId } from '../domain/user.js';
import { findUserById } from './find-user-by-id.js';
import { authStateOf } from './get-user-auth-state.use-case.js';
import type { UserRepository } from './ports.js';

export type UserAccount = {
  readonly userId: UserId;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly hasPassword: boolean;
  readonly canAuthenticate: boolean;
  readonly tokenVersion: number;
};

/** Façade for federation: who owns this email / id, and which sign-in methods does the account have? */
export class FindUserAccountUseCase {
  constructor(
    private readonly users: UserRepository,
    private readonly clock: Clock,
  ) {}

  async execute(
    input: { email: string } | { userId: string },
  ): Promise<UserAccount | undefined> {
    const user = await this.#load(input);
    if (!user) return undefined;
    const state = authStateOf(user, this.clock.now());
    return {
      userId: user.id,
      email: user.email.value,
      emailVerified: state.emailVerified,
      hasPassword: user.passwordHash !== null,
      canAuthenticate: state.canAuthenticate,
      tokenVersion: state.tokenVersion,
    };
  }

  async #load(
    input: { email: string } | { userId: string },
  ): Promise<User | undefined> {
    if ('userId' in input) return findUserById(this.users, input.userId);
    const email = Email.create(input.email);
    return email.ok ? this.users.findByEmail(email.value) : undefined;
  }
}
