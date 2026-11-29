import { decodeCursor, encodeCursor } from './audit-cursor.js';

const ID = '01938a4c-0000-7000-8000-000000000001';

describe('audit cursor', () => {
  it('round-trips', () => {
    const at = new Date('2026-11-29T10:00:00.123Z');

    expect(decodeCursor(encodeCursor({ occurredAt: at, id: ID }))).toEqual({
      ok: true,
      value: { occurredAt: at, id: ID },
    });
  });

  it('malformed cursor → InvalidCursor', () => {
    const b64 = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const raw of [
      'not base64 !!',
      Buffer.from('not json').toString('base64url'),
      b64({ t: 'yesterday', id: ID }),
      b64({ t: '2026-11-29T10:00:00.000Z', id: 'nope' }),
      b64({ t: '2026-11-29T10:00:00.000Z', id: ID, extra: 1 }),
      b64([1, 2]),
    ]) {
      const result = decodeCursor(raw);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error.code).toBe('AUDIT.INVALID_CURSOR');
    }
  });
});
