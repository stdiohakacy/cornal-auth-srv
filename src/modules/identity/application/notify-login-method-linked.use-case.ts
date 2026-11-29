import { ok, type Result } from '#src/shared/domain/result.js';
import type { UserId } from '../domain/user.js';
import type { EmailSender, UserRepository } from './ports.js';

/** Security notice after a sign-in method (Google) is linked, automatically or from settings. */
export class NotifyLoginMethodLinkedUseCase {
  constructor(
    private readonly users: UserRepository,
    private readonly emails: EmailSender,
    private readonly loginUrl: string,
  ) {}

  async execute(input: {
    userId: UserId;
    provider: 'google';
  }): Promise<Result<'sent' | 'user_missing', never>> {
    const user = await this.users.findById(input.userId);
    if (!user) return ok('user_missing');
    await this.emails.send({
      to: user.email.value,
      template: 'login-method-linked',
      data: { link: this.loginUrl, provider: input.provider },
    });
    return ok('sent');
  }
}
