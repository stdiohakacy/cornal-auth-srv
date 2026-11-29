import { FederatedIdentity } from './federated-identity.js';

const now = new Date('2026-11-29T10:00:00Z');
const later = new Date('2026-11-29T11:00:00Z');

const linked = (auto = false) =>
  FederatedIdentity.link({
    userId: 'u1',
    provider: 'google',
    subject: 'g-123',
    email: 'a@b.co',
    emailVerified: true,
    auto,
    now,
  });

describe('FederatedIdentity', () => {
  it('link raises federation.identity.linked with the owner and whether it was automatic', () => {
    const identity = linked(true);

    expect(identity.pendingEvents).toMatchObject([
      {
        type: 'federation.identity.linked',
        aggregateId: identity.id,
        payload: { userId: 'u1', provider: 'google', auto: true },
      },
    ]);
    expect(identity.snapshot).toMatchObject({
      subject: 'g-123',
      linkedAt: now,
      lastUsedAt: null,
    });
  });

  it('recordSignIn refreshes the profile and lastUsedAt without an event', () => {
    const identity = linked();
    identity.pullEvents();

    identity.recordSignIn({
      email: 'new@b.co',
      emailVerified: false,
      now: later,
    });

    expect(identity.pendingEvents).toEqual([]);
    expect(identity.snapshot).toMatchObject({
      email: 'new@b.co',
      emailVerified: false,
      lastUsedAt: later,
    });
  });

  it('unlink raises federation.identity.unlinked', () => {
    const identity = linked();
    identity.pullEvents();

    identity.unlink(later);

    expect(identity.pendingEvents).toMatchObject([
      {
        type: 'federation.identity.unlinked',
        payload: { userId: 'u1', provider: 'google' },
      },
    ]);
  });
});
