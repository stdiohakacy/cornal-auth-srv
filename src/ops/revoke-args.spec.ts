import { parseRevokeArgs } from './revoke-args.js';

const ID = '01900000-0000-7000-8000-000000000001';

describe('parseRevokeArgs', () => {
  it('parses each mode, with --dry-run', () => {
    expect(parseRevokeArgs(['--user', ID])).toEqual({
      ok: true,
      value: { mode: 'user', id: ID, dryRun: false },
    });
    expect(parseRevokeArgs(['--org', ID, '--dry-run'])).toEqual({
      ok: true,
      value: { mode: 'org', id: ID, dryRun: true },
    });
    expect(parseRevokeArgs(['--all-sessions'])).toEqual({
      ok: true,
      value: { mode: 'all-sessions', dryRun: false },
    });
  });

  it('refuses no mode, two modes, a missing or malformed id, unknown flags', () => {
    for (const argv of [
      [],
      ['--user', ID, '--org', ID],
      ['--user'],
      ['--org', 'not-a-uuid'],
      ['--all-sessions', '--force'],
    ])
      expect(parseRevokeArgs(argv).ok).toBe(false);
  });
});
