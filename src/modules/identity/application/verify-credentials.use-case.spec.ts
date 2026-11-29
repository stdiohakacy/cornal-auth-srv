import { createHash } from 'node:crypto';
import { RecordingAuditRecorder } from '#src/shared/application/audit.test-support.js';
import { err } from '#src/shared/domain/result.js';
import { ServiceBusyError } from '#src/shared/domain/service-busy.error.js';
import {
  fakeHasher,
  fixedClock,
  InMemoryAttemptCounter,
  InMemoryUserRepository,
  NOW,
  passthroughUow,
} from './identity.test-support.js';
import { VerifyCredentialsUseCase } from './verify-credentials.use-case.js';

const DUMMY = '$argon2id$dummy';
const PASSWORD = 'correct-horse-battery';

function setup() {
  const users = new InMemoryUserRepository();
  const counter = new InMemoryAttemptCounter();
  const { hasher, verify } = fakeHasher();
  const audit = new RecordingAuditRecorder();
  const useCase = new VerifyCredentialsUseCase(
    users,
    hasher,
    counter,
    passthroughUow,
    fixedClock,
    DUMMY,
    audit,
  );
  return { users, counter, verify, useCase, audit };
}

describe('VerifyCredentialsUseCase', () => {
  it('unknown email verifies against the dummy hash and returns InvalidCredentials', async () => {
    const { verify, useCase } = setup();

    const result = await useCase.execute({
      email: 'ghost@b.co',
      password: PASSWORD,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY.INVALID_CREDENTIALS' },
    });
    expect(verify).toHaveBeenCalledWith(PASSWORD, DUMMY);
  });

  it('malformed email still costs one dummy verification', async () => {
    const { verify, useCase } = setup();

    expect(
      (await useCase.execute({ email: 'not-an-email', password: PASSWORD })).ok,
    ).toBe(false);
    expect(verify).toHaveBeenCalledWith(PASSWORD, DUMMY);
  });

  it('wrong password increments counter; 5th failure locks and saves', async () => {
    const { users, counter, useCase } = setup();
    const user = users.seed('a@b.co');

    for (let i = 0; i < 4; i += 1)
      await useCase.execute({ email: 'a@b.co', password: 'wrong-password-x' });
    expect(users.rows.get(user.id)?.status).toBe('active');

    const fifth = await useCase.execute({
      email: 'a@b.co',
      password: 'wrong-password-x',
    });

    expect(fifth).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY.INVALID_CREDENTIALS' },
    });
    // The counter restarts once the account is locked: a fresh budget after the lock expires.
    expect(counter.counts.has(user.id)).toBe(false);
    expect(users.rows.get(user.id)?.status).toBe('locked');
    expect(users.rows.get(user.id)?.lockedUntil).toEqual(
      new Date(NOW.getTime() + 15 * 60_000),
    );
  });

  it('locked user → AccountLocked without hashing', async () => {
    const { users, verify, useCase } = setup();
    const user = users.seed('a@b.co');
    user.lock(NOW, 15 * 60_000);

    const result = await useCase.execute({
      email: 'a@b.co',
      password: PASSWORD,
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'IDENTITY.ACCOUNT_LOCKED' },
    });
    expect(verify).not.toHaveBeenCalled();
  });

  it('correct password resets counter', async () => {
    const { users, counter, useCase } = setup();
    const user = users.seed('a@b.co');
    counter.counts.set(user.id, 3);

    const result = await useCase.execute({
      email: 'a@b.co',
      password: PASSWORD,
    });

    expect(result).toEqual({
      ok: true,
      value: { userId: user.id, emailVerified: false, tokenVersion: 0 },
    });
    expect(counter.counts.has(user.id)).toBe(false);
  });

  it('lockout counter unavailable on a wrong password → ServiceBusyError (fail closed)', async () => {
    const { users, counter, useCase } = setup();
    users.seed('a@b.co');
    counter.unavailable = true;

    expect(
      await useCase.execute({ email: 'a@b.co', password: 'wrong-password-x' }),
    ).toMatchObject({
      ok: false,
      error: { code: 'COMMON.SERVICE_UNAVAILABLE' },
    });
  });

  it('lockout counter unavailable on a correct password → ServiceBusyError', async () => {
    const { users, counter, useCase } = setup();
    users.seed('a@b.co');
    counter.unavailable = true;

    expect(
      await useCase.execute({ email: 'a@b.co', password: PASSWORD }),
    ).toMatchObject({
      ok: false,
      error: { code: 'COMMON.SERVICE_UNAVAILABLE' },
    });
  });

  it('busy → ServiceBusyError', async () => {
    const { users, verify, useCase } = setup();
    users.seed('a@b.co');
    verify.mockResolvedValueOnce(err(new ServiceBusyError(1)));

    expect(
      await useCase.execute({ email: 'a@b.co', password: PASSWORD }),
    ).toMatchObject({
      ok: false,
      error: { code: 'COMMON.SERVICE_UNAVAILABLE' },
    });
  });

  describe('audit', () => {
    it('wrong password records login_failed with the user', async () => {
      const { users, useCase, audit } = setup();
      const user = users.seed('a@b.co');

      await useCase.execute({ email: 'a@b.co', password: 'wrong-password-1' });

      expect(audit.entries).toEqual([
        {
          action: 'session.login_failed',
          outcome: 'failure',
          subjectUserId: user.id,
          metadata: { reason: 'invalid_credentials' },
        },
      ]);
    });

    it('unknown email records login_failed with emailHash and no subject', async () => {
      const { useCase, audit } = setup();

      await useCase.execute({ email: ' Nobody@B.co ', password: PASSWORD });

      expect(audit.entries).toEqual([
        {
          action: 'session.login_failed',
          outcome: 'failure',
          subjectUserId: null,
          metadata: {
            reason: 'invalid_credentials',
            emailHash: createHash('sha256').update('nobody@b.co').digest('hex'),
          },
        },
      ]);
    });

    it('locked account records reason account_locked', async () => {
      const { users, useCase, audit } = setup();
      const user = users.seed('l@b.co');
      user.lock(NOW, 60_000);

      await useCase.execute({ email: 'l@b.co', password: PASSWORD });

      expect(audit.entries).toMatchObject([
        { subjectUserId: user.id, metadata: { reason: 'account_locked' } },
      ]);
    });

    it('success records nothing', async () => {
      const { users, useCase, audit } = setup();
      users.seed('ok@b.co');

      expect(
        (await useCase.execute({ email: 'ok@b.co', password: PASSWORD })).ok,
      ).toBe(true);
      expect(audit.entries).toEqual([]);
    });
  });
});
