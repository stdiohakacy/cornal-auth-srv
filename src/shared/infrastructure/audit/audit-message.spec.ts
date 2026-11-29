import { auditHeaders, routeOf } from './audit-message.js';

describe('audit messages', () => {
  it('routes audit.* to nats and the rest to local', () => {
    expect(routeOf({ topic: 'audit.session.started' })).toBe('nats');
    expect(routeOf({ topic: 'session.started' })).toBe('local');
    expect(routeOf({ topic: 'auditing.x' })).toBe('local');
  });

  it('auditHeaders strips control characters and caps the user agent at 512', () => {
    const headers = auditHeaders({
      requestId: 'req-1',
      ip: '1.2.3.4',
      userAgent: `a\u0000b\nc${'x'.repeat(600)}`,
      actorId: 'u1',
    });

    expect(headers).toMatchObject({
      'x-request-id': 'req-1',
      'x-actor-id': 'u1',
      'x-ip': '1.2.3.4',
    });
    expect(headers['x-user-agent']?.startsWith('abc')).toBe(true);
    expect(headers['x-user-agent']).toHaveLength(512);
  });

  it('omits missing values', () => {
    expect(
      auditHeaders({
        requestId: 'req-1',
        ip: undefined,
        userAgent: undefined,
        actorId: undefined,
      }),
    ).toEqual({ 'x-request-id': 'req-1' });
    expect(auditHeaders(undefined)).toEqual({});
  });
});
