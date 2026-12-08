import type {
  RevocationIssuer,
  UnitOfWork,
} from '#src/shared/application/ports.js';
import { ok } from '#src/shared/domain/result.js';
import type { OrganizationId } from '../domain/organization.js';
import type { OrganizationRepository } from './ports.js';

export type RevokeOrgTokensOutcome =
  { readonly found: false } | { readonly found: true; readonly epoch: number };

/**
 * Ops façade (`pnpm ops:revoke --org`): every token scoped to the org goes stale now (epoch++
 * plus an `org` revocation); holders refresh and are re-checked against current memberships.
 */
export class RevokeOrgTokensUseCase {
  constructor(
    private readonly orgs: OrganizationRepository,
    private readonly uow: UnitOfWork,
    private readonly revocations: RevocationIssuer,
  ) {}

  async execute(input: {
    orgId: string;
    reason: string;
  }): Promise<RevokeOrgTokensOutcome> {
    const result = await this.uow.run<RevokeOrgTokensOutcome, never>(
      async () => {
        // an operator-supplied id, validated as a UUID by the CLI
        const org = await this.orgs.findById(input.orgId as OrganizationId);
        if (!org) return ok({ found: false });
        org.bumpAuthzEpoch();
        await this.orgs.save(org);
        const epoch = org.snapshot.authzEpoch;
        await this.revocations.issue({
          kind: 'org',
          subjectId: org.id,
          minVersion: epoch,
          reason: input.reason,
        });
        return ok({ found: true, epoch });
      },
    );
    if (!result.ok) throw new Error('unreachable');
    return result.value;
  }
}
