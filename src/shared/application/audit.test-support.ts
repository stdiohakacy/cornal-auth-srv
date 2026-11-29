import type { AuditEntry, AuditRecorder } from './ports.js';

/** Keeps every recorded audit entry for assertions. */
export class RecordingAuditRecorder implements AuditRecorder {
  readonly entries: AuditEntry[] = [];

  async record(entry: AuditEntry): Promise<void> {
    this.entries.push(entry);
  }
}
