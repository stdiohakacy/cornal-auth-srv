import { detachCutoff, partitionsToEnsure } from './partition-plan.js';

describe('partition plan', () => {
  it('ensures the current month and the next two, in UTC, across a year end', () => {
    // 2026-11-30T23:30-05:00 is already December in UTC
    expect(
      partitionsToEnsure(new Date('2026-11-30T23:30:00-05:00'), 2),
    ).toEqual([
      { name: 'audit_logs_2026_12', from: '2026-12-01', to: '2027-01-01' },
      { name: 'audit_logs_2027_01', from: '2027-01-01', to: '2027-02-01' },
      { name: 'audit_logs_2027_02', from: '2027-02-01', to: '2027-03-01' },
    ]);
  });

  it('names are zero-padded', () => {
    expect(partitionsToEnsure(new Date('2031-03-05T00:00:00Z'), 0)).toEqual([
      { name: 'audit_logs_2031_03', from: '2031-03-01', to: '2031-04-01' },
    ]);
  });

  it('the detach cutoff is 13 months back', () => {
    expect(detachCutoff(new Date('2026-11-15T12:00:00Z'), 13)).toBe(
      '2025-10-01',
    );
    expect(detachCutoff(new Date('2026-01-31T12:00:00Z'), 13)).toBe(
      '2024-12-01',
    );
  });
});
