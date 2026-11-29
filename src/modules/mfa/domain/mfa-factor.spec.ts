import { MfaFactor } from './mfa-factor.js';

const sealed = { keyId: 'k1', ciphertext: Buffer.from('sealed') };
const now = new Date('2026-11-28T10:00:00Z');

describe('MfaFactor', () => {
  it('enroll starts unconfirmed', () => {
    const factor = MfaFactor.enroll({ userId: 'u1', ...sealed, now });

    expect(factor.confirmed).toBe(false);
    expect(factor.userId).toBe('u1');
    expect(factor.sealed).toEqual(sealed);
    expect(factor.pendingEvents).toEqual([]);
  });

  it('MfaFactor.confirm raises mfa.totp.enrolled once', () => {
    const factor = MfaFactor.enroll({ userId: 'u1', ...sealed, now });

    factor.confirm(now);

    expect(factor.confirmed).toBe(true);
    expect(factor.pendingEvents).toMatchObject([
      {
        type: 'mfa.totp.enrolled',
        aggregateId: factor.id,
        payload: { userId: 'u1', factorId: factor.id },
      },
    ]);
    expect(() => factor.confirm(now)).toThrow(/already confirmed/);
  });

  it('disable raises mfa.totp.disabled for a confirmed factor only', () => {
    const pending = MfaFactor.enroll({ userId: 'u1', ...sealed, now });
    expect(() => pending.disable(now)).toThrow(/not confirmed/);

    const factor = MfaFactor.enroll({ userId: 'u1', ...sealed, now });
    factor.confirm(now);
    factor.pullEvents();
    factor.disable(now);

    expect(factor.pendingEvents).toMatchObject([
      {
        type: 'mfa.totp.disabled',
        payload: { userId: 'u1', factorId: factor.id },
      },
    ]);
  });
});
