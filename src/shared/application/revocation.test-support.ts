import type { RevocationRequest } from '../domain/revocation.js';
import type { RevocationIssuer } from './ports.js';

/** Keeps every issued revocation for assertions. */
export class RecordingRevocationIssuer implements RevocationIssuer {
  readonly issued: RevocationRequest[] = [];

  async issue(request: RevocationRequest): Promise<void> {
    this.issued.push(request);
  }
}
