import type {
  RevocationIssuer,
  UnitOfWork,
} from '#src/shared/application/ports.js';
import { InvariantViolation } from '#src/shared/domain/domain-error.js';
import { ok } from '#src/shared/domain/result.js';
import type { OrganizationId } from '../domain/organization.js';
import type { OrganizationRepository } from './ports.js';

/** Organization settings (`org:manage`). Today: the MFA requirement. */
export class UpdateOrgSettingsUseCase {
  constructor(
    private readonly orgs: OrganizationRepository,
    private readonly uow: UnitOfWork,
    private readonly revocations: RevocationIssuer,
  ) {}

  async execute(input: { orgId: string; mfaRequired: boolean }): Promise<void> {
    await this.uow.run(async () => {
      // orgId comes from the route and matched the token's org in PermissionsGuard
      const org = await this.orgs.findById(input.orgId as OrganizationId);
      if (!org)
        throw new InvariantViolation(`Organization ${input.orgId} is missing`);
      const epoch = org.snapshot.authzEpoch;
      if (!org.requireMfa(input.mfaRequired)) return ok(undefined);
      await this.orgs.save(org);
      if (org.snapshot.authzEpoch !== epoch)
        await this.revocations.issue({
          kind: 'org',
          subjectId: org.id,
          minVersion: org.snapshot.authzEpoch,
          reason: 'mfa_required',
        });
      return ok(undefined);
    });
  }
}
