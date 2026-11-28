import { z } from 'zod';
import {
  type RevocationEntry,
  RevocationEntrySchema,
} from '#src/contracts/revocation.schemas.js';
import type { RevocationSnapshotReader } from '#src/modules/revocation/application/ports.js';
import { seconds } from '#src/shared/domain/duration.js';

/**
 * Tolerant reader of the strict contract: same fields, but keys a newer auth-api adds are dropped,
 * so a rolling deploy of auth-api never breaks the snapshot fallback of older agents.
 */
const SnapshotBodySchema = z.object({
  entries: z.array(z.object(RevocationEntrySchema.shape)),
});

export function parseSnapshotEntries(body: unknown): RevocationEntry[] {
  return SnapshotBodySchema.parse(body).entries;
}

/** The agent's fallback source: auth-api's `GET /internal/revocations?snapshot=1`. */
export class HttpRevocationSnapshotReader implements RevocationSnapshotReader {
  constructor(
    private readonly baseUrl: string,
    private readonly internalToken: string,
    private readonly timeoutMs: number = seconds(1),
  ) {}

  async live(_now: Date): Promise<RevocationEntry[]> {
    const response = await fetch(
      new URL('/internal/revocations?snapshot=1', this.baseUrl),
      {
        headers: { 'x-internal-token': this.internalToken },
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    if (!response.ok)
      throw new Error(`revocation snapshot: HTTP ${response.status}`);
    return parseSnapshotEntries(await response.json());
  }
}
