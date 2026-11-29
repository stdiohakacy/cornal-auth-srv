import type { AuditLogEntry } from './ports.js';
import { encodeCursor } from './audit-cursor.js';
import { ListOrgAuditUseCase } from './list-org-audit.use-case.js';

const ORG = '01938a4c-0000-7000-8000-0000000000bb';
const entry = (n: number): AuditLogEntry => ({
  id: `01938a4c-0000-7000-8000-${String(n).padStart(12, '0')}`,
  occurredAt: new Date(Date.UTC(2026, 10, 29, 10, 0, 60 - n)),
  action: 'organization.role_created',
  outcome: 'success',
  actorUserId: null,
  subjectUserId: null,
  ip: null,
  userAgent: null,
  metadata: {},
});

function setup(rows: AuditLogEntry[]) {
  const calls: Parameters<ListOrgAuditUseCase['execute']>[0][] = [];
  const reader = {
    requests: [] as unknown[],
    pageForOrg: async (input: {
      orgId: string;
      limit: number;
      before?: { occurredAt: Date; id: string };
    }) => {
      reader.requests.push(input);
      return rows.slice(0, input.limit);
    },
  };
  return { reader, calls, useCase: new ListOrgAuditUseCase(reader) };
}

describe('ListOrgAuditUseCase', () => {
  it('returns nextCursor only when there is another page', async () => {
    const rows = [entry(1), entry(2), entry(3)];
    const { useCase } = setup(rows);

    const full = await useCase.execute({ orgId: ORG, limit: 2 });
    const last = await useCase.execute({ orgId: ORG, limit: 3 });

    expect(full).toEqual({
      ok: true,
      value: {
        entries: [entry(1), entry(2)],
        nextCursor: encodeCursor(entry(2)),
      },
    });
    expect(last).toEqual({
      ok: true,
      value: { entries: rows, nextCursor: null },
    });
  });

  it('limit defaults to 50 and the cursor becomes the keyset bound', async () => {
    const { reader, useCase } = setup([]);

    await useCase.execute({ orgId: ORG });
    await useCase.execute({ orgId: ORG, cursor: encodeCursor(entry(7)) });

    expect(reader.requests).toEqual([
      { orgId: ORG, limit: 51 },
      {
        orgId: ORG,
        limit: 51,
        before: { occurredAt: entry(7).occurredAt, id: entry(7).id },
      },
    ]);
  });

  it('a malformed cursor is refused before reading', async () => {
    const { reader, useCase } = setup([]);

    const result = await useCase.execute({ orgId: ORG, cursor: 'x' });

    expect(result.ok).toBe(false);
    expect(reader.requests).toEqual([]);
  });
});
