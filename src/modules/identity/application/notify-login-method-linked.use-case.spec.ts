import {
  capturingEmailSender,
  InMemoryUserRepository,
} from './identity.test-support.js';
import { NotifyLoginMethodLinkedUseCase } from './notify-login-method-linked.use-case.js';

describe('NotifyLoginMethodLinkedUseCase', () => {
  it("sends login-method-linked to the user's email", async () => {
    const users = new InMemoryUserRepository();
    const owner = users.seed('a@b.co');
    const email = capturingEmailSender();

    const result = await new NotifyLoginMethodLinkedUseCase(
      users,
      email.sender,
      'https://app.test/login',
    ).execute({ userId: owner.id, provider: 'google' });

    expect(result).toEqual({ ok: true, value: 'sent' });
    expect(email.sent).toEqual([
      {
        to: 'a@b.co',
        template: 'login-method-linked',
        data: { link: 'https://app.test/login', provider: 'google' },
      },
    ]);
  });
});
