import { AuditedEvents } from './audited-events.js';

describe('AuditedEvents', () => {
  it('only registered types are audited', () => {
    const audited = new AuditedEvents();
    audited.register('session.started', 'mfa.totp.disabled');

    expect(audited.isAudited('session.started')).toBe(true);
    expect(audited.isAudited('identity.user.registered')).toBe(false);
  });
});
