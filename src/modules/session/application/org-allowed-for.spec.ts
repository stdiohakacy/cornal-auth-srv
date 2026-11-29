import { deviceFingerprint, type OrgContext, orgAllowedFor } from './ports.js';

const context = (mfaRequired: boolean): OrgContext => ({
  orgId: 'o1',
  membershipId: 'm1',
  mv: 1,
  ov: 1,
  pcv: 1,
  pbits: 'AQ',
  mfaRequired,
});

describe('orgAllowedFor', () => {
  it('orgAllowedFor allows mfa amr and refuses pwd-only for MFA orgs', () => {
    expect(orgAllowedFor(context(true), ['pwd', 'mfa'])).toBe(true);
    expect(orgAllowedFor(context(true), ['pwd', 'otp', 'mfa'])).toBe(true);
    expect(orgAllowedFor(context(true), ['pwd', 'otp'])).toBe(false);
    expect(orgAllowedFor(context(true), ['pwd'])).toBe(false);
    expect(orgAllowedFor(context(false), ['pwd'])).toBe(true);
  });
});

describe('deviceFingerprint', () => {
  it('is stable per user agent and client type, and hides the raw values', () => {
    const web = deviceFingerprint('Mozilla/5.0', 'web');

    expect(web).toBe(deviceFingerprint('Mozilla/5.0', 'web'));
    expect(web).not.toBe(deviceFingerprint('Mozilla/5.0', 'mobile'));
    expect(web).not.toBe(deviceFingerprint('curl/8', 'web'));
    expect(web).not.toContain('Mozilla');
    expect(deviceFingerprint(null, 'web')).toMatch(/^[0-9a-f]{64}$/);
  });
});
