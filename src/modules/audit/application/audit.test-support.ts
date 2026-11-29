import type { AuditRow } from './audit-record.js';
import type { AuditFeed, AuditLogWriter, FeedMessage } from './ports.js';

export type FakeMessage = FeedMessage & {
  settled: 'ack' | 'nak' | 'term' | null;
};

export function fakeMessage(data: unknown): FakeMessage {
  const message: FakeMessage = {
    data,
    settled: null,
    ack: () => void (message.settled = 'ack'),
    nak: () => void (message.settled = 'nak'),
    term: () => void (message.settled = 'term'),
  };
  return message;
}

export class QueueFeed implements AuditFeed {
  readonly queue: FakeMessage[] = [];
  readonly requests: { max: number; expiresMs: number }[] = [];
  async fetch(max: number, expiresMs: number): Promise<FeedMessage[]> {
    this.requests.push({ max, expiresMs });
    return this.queue.splice(0, max);
  }
}

export class InMemoryAuditLog implements AuditLogWriter {
  readonly rows = new Map<string, AuditRow>();
  failNext = false;
  async insertMany(rows: readonly AuditRow[]): Promise<number> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('db down');
    }
    let inserted = 0;
    for (const row of rows) {
      if (this.rows.has(row.id)) continue;
      this.rows.set(row.id, row);
      inserted += 1;
    }
    return inserted;
  }
}
