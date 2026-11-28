import type { RevocationSnapshotResponse } from '#src/contracts/revocation.schemas.js';
import type { Clock } from '#src/shared/application/ports.js';
import type { RevocationSnapshotReader } from './ports.js';

/** The live revocation set, for agents starting up or falling back from Redis to Postgres. */
export class GetRevocationSnapshotUseCase {
  constructor(
    private readonly reader: RevocationSnapshotReader,
    private readonly clock: Clock,
  ) {}

  async execute(): Promise<RevocationSnapshotResponse> {
    const now = this.clock.now();
    return {
      generatedAt: now.toISOString(),
      entries: await this.reader.live(now),
    };
  }
}
