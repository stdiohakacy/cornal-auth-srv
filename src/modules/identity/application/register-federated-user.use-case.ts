import type { Clock, UnitOfWork } from '#src/shared/application/ports.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import { Email } from '../domain/email.js';
import { EmailTakenError } from '../domain/identity.errors.js';
import { User, type UserId } from '../domain/user.js';
import type { UserRepository } from './ports.js';

/**
 * Façade for federation: a social-only account for a provider-verified email. Joins the caller's
 * transaction, so the user and its linked identity commit together.
 */
export class RegisterFederatedUserUseCase {
  constructor(
    private readonly users: UserRepository,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
  ) {}

  async execute(input: {
    email: string;
  }): Promise<
    Result<{ userId: UserId; tokenVersion: number }, EmailTakenError>
  > {
    const email = Email.create(input.email);
    // the provider sent it; an address we cannot parse is treated like one already in use
    if (!email.ok) return err(new EmailTakenError());
    try {
      return await this.uow.run(async () => {
        if (await this.users.findByEmail(email.value))
          return err(new EmailTakenError());
        const user = User.registerFederated({
          email: email.value,
          now: this.clock.now(),
        });
        await this.users.save(user);
        return ok({ userId: user.id, tokenVersion: user.tokenVersion });
      });
    } catch (error) {
      if (error instanceof EmailTakenError) return err(error);
      throw error;
    }
  }
}
