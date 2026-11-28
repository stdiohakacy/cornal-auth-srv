import { ZodError } from 'zod';
import { parseSnapshotEntries } from './http-snapshot-reader.js';

const entry = {
  kind: 'session',
  subjectId: 's1',
  minVersion: null,
  expiresAt: '2026-11-28T10:00:00.000Z',
};

describe('parseSnapshotEntries', () => {
  it('ignores fields a newer auth-api adds, at both levels', () => {
    const entries = parseSnapshotEntries({
      generatedAt: '2026-11-28T09:59:00.000Z',
      cursor: '1700000000000-0',
      entries: [{ ...entry, reason: 'logout', issuedAt: 'x' }],
    });

    expect(entries).toEqual([entry]);
  });

  it('still rejects an entry it cannot apply', () => {
    expect(() =>
      parseSnapshotEntries({
        generatedAt: 'x',
        entries: [{ ...entry, kind: 'device' }],
      }),
    ).toThrow(ZodError);
    expect(() => parseSnapshotEntries({ generatedAt: 'x' })).toThrow(ZodError);
  });
});
