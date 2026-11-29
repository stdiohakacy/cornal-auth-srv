import {
  clockAt,
  passthroughUow,
} from '#src/modules/session/application/session.test-support.js';
import { base32Decode, totpCode, totpStep } from '../domain/totp.js';
import { ConfirmTotpEnrollmentUseCase } from './confirm-totp-enrollment.use-case.js';
import { DisableTotpUseCase } from './disable-totp.use-case.js';
import {
  InMemoryMfaFactors,
  InMemoryRecoveryCodes,
  labelOf,
  RecordingTokenRevoker,
  testRecoveryCodes,
  testSecrets,
} from './mfa.test-support.js';
import { StartTotpEnrollmentUseCase } from './start-totp-enrollment.use-case.js';
import { VerifyMfaCodeUseCase } from './verify-mfa-code.use-case.js';

const now = new Date('2026-11-29T10:00:00Z');

async function setup() {
  const factors = new InMemoryMfaFactors();
  const recovery = new InMemoryRecoveryCodes();
  const secrets = testSecrets();
  const codes = testRecoveryCodes();
  const clock = clockAt(now);
  const revoker = new RecordingTokenRevoker();
  const deps = [
    factors,
    recovery,
    secrets,
    codes,
    passthroughUow,
    clock,
  ] as const;
  const started = await new StartTotpEnrollmentUseCase(
    factors,
    secrets,
    labelOf('a@x.io'),
    passthroughUow,
    clock,
    'Cornal',
  ).execute({ userId: 'u1' });
  if (!started.ok) throw new Error('start failed');
  const secret = base32Decode(started.value.secret);
  const confirmed = await new ConfirmTotpEnrollmentUseCase(...deps).execute({
    userId: 'u1',
    code: totpCode(secret, totpStep(now.getTime())),
  });
  if (!confirmed.ok) throw new Error('confirm failed');
  const disable = new DisableTotpUseCase(
    factors,
    recovery,
    new VerifyMfaCodeUseCase(...deps),
    revoker,
    passthroughUow,
    clock,
  );
  const nextCode = totpCode(secret, totpStep(now.getTime()) + 1);
  return {
    factors,
    recovery,
    revoker,
    disable,
    nextCode,
    recoveryCodes: confirmed.value.recoveryCodes,
  };
}

describe('DisableTotpUseCase', () => {
  it('disable requires a valid code and leaves MFA on otherwise', async () => {
    const t = await setup();

    expect(
      await t.disable.execute({ userId: 'u1', code: '000000' }),
    ).toMatchObject({ ok: false, error: { code: 'MFA.INVALID_CODE' } });
    expect(await t.factors.confirmedOf('u1')).toBeDefined();
    expect(await t.recovery.remaining('u1')).toBe(10);
    expect(t.revoker.revoked).toEqual([]);
  });

  it('disable deletes the factor and codes, and revokes the user tokens', async () => {
    const t = await setup();

    expect(await t.disable.execute({ userId: 'u1', code: t.nextCode })).toEqual(
      { ok: true, value: undefined },
    );

    expect(await t.factors.confirmedOf('u1')).toBeUndefined();
    expect(await t.recovery.remaining('u1')).toBe(0);
    expect(t.revoker.revoked).toEqual([
      { userId: 'u1', reason: 'mfa_disabled' },
    ]);
  });

  it('disable accepts a recovery code as step-up', async () => {
    const t = await setup();
    const [recoveryCode = ''] = t.recoveryCodes;

    expect((await t.disable.execute({ userId: 'u1', recoveryCode })).ok).toBe(
      true,
    );
    expect(await t.factors.confirmedOf('u1')).toBeUndefined();
  });

  it('disable without a factor → MfaNotEnrolledError', async () => {
    const t = await setup();
    await t.disable.execute({ userId: 'u1', code: t.nextCode });

    expect(
      await t.disable.execute({ userId: 'u1', code: t.nextCode }),
    ).toMatchObject({ ok: false, error: { code: 'MFA.NOT_ENROLLED' } });
  });
});
