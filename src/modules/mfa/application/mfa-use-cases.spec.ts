import { totpCode, totpStep, base32Decode } from '../domain/totp.js';
import {
  clockAt,
  passthroughUow,
} from '#src/modules/session/application/session.test-support.js';
import { ConfirmTotpEnrollmentUseCase } from './confirm-totp-enrollment.use-case.js';
import { GetMfaStatusUseCase } from './get-mfa-status.use-case.js';
import {
  InMemoryMfaFactors,
  InMemoryRecoveryCodes,
  labelOf,
  testRecoveryCodes,
  testSecrets,
} from './mfa.test-support.js';
import { StartTotpEnrollmentUseCase } from './start-totp-enrollment.use-case.js';
import { VerifyMfaCodeUseCase } from './verify-mfa-code.use-case.js';

const now = new Date('2026-11-28T10:00:00Z');

function setup() {
  const factors = new InMemoryMfaFactors();
  const recovery = new InMemoryRecoveryCodes();
  const secrets = testSecrets();
  const codes = testRecoveryCodes();
  const clock = clockAt(now);
  return {
    factors,
    recovery,
    start: new StartTotpEnrollmentUseCase(
      factors,
      secrets,
      labelOf('a@x.io'),
      passthroughUow,
      clock,
      'Cornal',
    ),
    confirm: new ConfirmTotpEnrollmentUseCase(
      factors,
      recovery,
      secrets,
      codes,
      passthroughUow,
      clock,
    ),
    verify: new VerifyMfaCodeUseCase(
      factors,
      recovery,
      secrets,
      codes,
      passthroughUow,
      clock,
    ),
    status: new GetMfaStatusUseCase(factors, recovery),
  };
}
const codeFor = (secret: string, at = now) =>
  totpCode(base32Decode(secret), totpStep(at.getTime()));

async function enrolled(t: ReturnType<typeof setup>) {
  const started = await t.start.execute({ userId: 'u1' });
  if (!started.ok) throw new Error('start failed');
  const code = codeFor(started.value.secret);
  const confirmed = await t.confirm.execute({ userId: 'u1', code });
  if (!confirmed.ok) throw new Error('confirm failed');
  return {
    ...started.value,
    code,
    recoveryCodes: confirmed.value.recoveryCodes,
  };
}

describe('MFA use cases', () => {
  it('start replaces a pending factor and refuses when already enrolled', async () => {
    const t = setup();
    const first = await t.start.execute({ userId: 'u1' });
    const second = await t.start.execute({ userId: 'u1' });

    expect(first.ok && second.ok).toBe(true);
    expect(t.factors.factors.size).toBe(1);
    if (!second.ok) return;
    expect(second.value.otpauthUri).toContain(
      'otpauth://totp/Cornal:a%40x.io?secret=',
    );
    expect(second.value.otpauthUri).toContain(second.value.secret);

    await t.confirm.execute({
      userId: 'u1',
      code: codeFor(second.value.secret),
    });
    expect(await t.start.execute({ userId: 'u1' })).toMatchObject({
      ok: false,
      error: { code: 'MFA.ALREADY_ENROLLED' },
    });
  });

  it('confirm with a wrong code fails and leaves the factor pending', async () => {
    const t = setup();
    const started = await t.start.execute({ userId: 'u1' });
    if (!started.ok) return;
    const wrong =
      codeFor(started.value.secret) === '000000' ? '111111' : '000000';

    expect(
      await t.confirm.execute({ userId: 'u1', code: wrong }),
    ).toMatchObject({
      ok: false,
      error: { code: 'MFA.INVALID_CODE' },
    });
    expect((await t.status.execute({ userId: 'u1' })).totp).toBe('pending');
  });

  it('confirm without a pending factor → MfaNotEnrolledError', async () => {
    const t = setup();

    expect(
      await t.confirm.execute({ userId: 'u1', code: '123456' }),
    ).toMatchObject({
      ok: false,
      error: { code: 'MFA.NOT_ENROLLED' },
    });
  });

  it('confirm returns 10 recovery codes and stores only hashes', async () => {
    const t = setup();
    const { recoveryCodes } = await enrolled(t);

    expect(recoveryCodes).toHaveLength(10);
    const stored = [...(t.recovery.byUser.get('u1')?.keys() ?? [])];
    expect(stored).toHaveLength(10);
    for (const code of recoveryCodes) expect(stored).not.toContain(code);
    expect(await t.status.execute({ userId: 'u1' })).toEqual({
      totp: 'enabled',
      recoveryCodesRemaining: 10,
    });
  });

  it('rejects the confirmation code when presented again', async () => {
    const t = setup();
    const { code } = await enrolled(t);

    expect(await t.verify.execute({ userId: 'u1', code })).toMatchObject({
      ok: false,
      error: { code: 'MFA.INVALID_CODE' },
    });
  });

  it('verify accepts a fresh code from the next step', async () => {
    const t = setup();
    const { secret } = await enrolled(t);
    const next = totpCode(base32Decode(secret), totpStep(now.getTime()) + 1);

    expect(await t.verify.execute({ userId: 'u1', code: next })).toEqual({
      ok: true,
      value: { method: 'totp' },
    });
  });

  it('verify accepts a recovery code once', async () => {
    const t = setup();
    const { recoveryCodes } = await enrolled(t);
    const [code = ''] = recoveryCodes;

    expect(
      await t.verify.execute({
        userId: 'u1',
        recoveryCode: code.toUpperCase(),
      }),
    ).toEqual({ ok: true, value: { method: 'recovery' } });
    expect(
      await t.verify.execute({ userId: 'u1', recoveryCode: code }),
    ).toMatchObject({
      ok: false,
      error: { code: 'MFA.INVALID_CODE' },
    });
    expect(
      (await t.status.execute({ userId: 'u1' })).recoveryCodesRemaining,
    ).toBe(9);
  });

  it('verify without a factor → MfaNotEnrolledError', async () => {
    const t = setup();

    expect(
      await t.verify.execute({ userId: 'u1', code: '123456' }),
    ).toMatchObject({
      ok: false,
      error: { code: 'MFA.NOT_ENROLLED' },
    });
  });
});
