import { toAuditRow } from './audit-record.js';

const ID = '01938a4c-0000-7000-8000-000000000001';
const USER = '01938a4c-0000-7000-8000-0000000000aa';
const ORG = '01938a4c-0000-7000-8000-0000000000bb';
const ACTOR = '01938a4c-0000-7000-8000-0000000000cc';

const envelope = (over: Record<string, unknown> = {}) => ({
  id: ID,
  topic: 'audit.session.started',
  createdAt: Date.UTC(2026, 10, 29, 10),
  headers: {
    'x-request-id': 'req-1',
    'x-actor-id': ACTOR,
    'x-ip': '203.0.113.9',
    'x-user-agent': 'ua',
  },
  payload: {
    id: 'evt-1',
    type: 'session.started',
    aggregateType: 'Session',
    aggregateId: 'sess-1',
    occurredAt: '2026-11-29T09:59:00.000Z',
    payload: { userId: USER, orgId: ORG, amr: ['pwd'] },
  },
  ...over,
});

describe('toAuditRow', () => {
  it('maps session.started with subject, org, amr metadata and the request headers', () => {
    expect(toAuditRow(envelope())).toEqual({
      ok: true,
      value: {
        id: ID,
        occurredAt: new Date('2026-11-29T09:59:00.000Z'),
        orgId: ORG,
        actorUserId: ACTOR,
        subjectUserId: USER,
        action: 'session.started',
        outcome: 'success',
        ip: '203.0.113.9',
        userAgent: 'ua',
        requestId: 'req-1',
        metadata: {
          amr: ['pwd'],
          aggregateType: 'Session',
          aggregateId: 'sess-1',
        },
      },
    });
  });

  it('password_changed takes the subject from the User aggregate id', () => {
    const row = toAuditRow(
      envelope({
        topic: 'audit.identity.user.password_changed',
        payload: {
          type: 'identity.user.password_changed',
          aggregateType: 'User',
          aggregateId: USER,
          occurredAt: '2026-11-29T09:59:00.000Z',
          payload: { reason: 'change' },
        },
      }),
    );

    expect(row).toMatchObject({
      ok: true,
      value: {
        subjectUserId: USER,
        orgId: null,
        metadata: { reason: 'change' },
      },
    });
  });

  it('reuse_detected and login_failed default to failure; a recorder outcome wins', () => {
    const reuse = toAuditRow(
      envelope({
        topic: 'audit.session.refresh_reuse_detected',
        payload: { type: 'x', payload: { userId: USER } },
      }),
    );
    const recorded = toAuditRow(
      envelope({
        topic: 'audit.session.started',
        payload: { outcome: 'failure', payload: {} },
      }),
    );

    expect(reuse).toMatchObject({ value: { outcome: 'failure' } });
    expect(recorded).toMatchObject({ value: { outcome: 'failure' } });
  });

  it('an invalid ip or a non-uuid actor/subject becomes null; createdAt backs a missing occurredAt', () => {
    const row = toAuditRow(
      envelope({
        headers: { 'x-ip': 'not-an-ip', 'x-actor-id': 'nope' },
        payload: { payload: { userId: 'not-a-uuid' } },
      }),
    );

    expect(row).toMatchObject({
      ok: true,
      value: {
        ip: null,
        actorUserId: null,
        subjectUserId: null,
        requestId: null,
        userAgent: null,
        occurredAt: new Date(Date.UTC(2026, 10, 29, 10)),
      },
    });
  });

  it('missing id, foreign topic or non-object input → malformed', () => {
    expect(toAuditRow(envelope({ id: 'x' }))).toEqual({
      ok: false,
      error: 'malformed',
    });
    expect(toAuditRow(envelope({ topic: 'session.started' }))).toEqual({
      ok: false,
      error: 'malformed',
    });
    expect(toAuditRow('{}')).toEqual({ ok: false, error: 'malformed' });
  });
});
