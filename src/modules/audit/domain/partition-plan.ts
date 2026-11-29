/** One monthly `audit_logs` partition: [from, to) in UTC dates. */
export type MonthPartition = {
  readonly name: string;
  readonly from: string;
  readonly to: string;
};

const pad = (n: number) => String(n).padStart(2, '0');
/** First day of the UTC month `offset` months away from `now`'s month. */
const monthStart = (now: Date, offset: number): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
const isoDate = (d: Date) =>
  `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-01`;

/** The current UTC month and the next `ahead` months. */
export function partitionsToEnsure(
  now: Date,
  ahead: number,
  table = 'audit_logs',
): MonthPartition[] {
  return Array.from({ length: ahead + 1 }, (_, i) => {
    const from = monthStart(now, i);
    return {
      name: `${table}_${from.getUTCFullYear()}_${pad(from.getUTCMonth() + 1)}`,
      from: isoDate(from),
      to: isoDate(monthStart(now, i + 1)),
    };
  });
}

/** Partitions whose upper bound is on or before this date are older than the retention. */
export function detachCutoff(now: Date, retentionMonths: number): string {
  return isoDate(monthStart(now, -retentionMonths));
}
