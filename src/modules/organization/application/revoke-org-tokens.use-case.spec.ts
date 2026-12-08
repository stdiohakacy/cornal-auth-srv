import { RecordingRevocationIssuer } from '#src/shared/application/revocation.test-support.js';
import { Organization } from '../domain/organization.js';
import { Slug } from '../domain/slug.js';
import {
  InMemoryOrganizations,
  NOW,
  passthroughUow,
} from './organization.test-support.js';
import { RevokeOrgTokensUseCase } from './revoke-org-tokens.use-case.js';

describe('RevokeOrgTokensUseCase', () => {
  it('bumps the epoch and issues an org revocation at the new epoch', async () => {
    const orgs = new InMemoryOrganizations();
    const revocations = new RecordingRevocationIssuer();
    const slug = Slug.create('acme');
    if (!slug.ok) throw new Error('slug');
    const org = Organization.create({
      name: 'Acme',
      slug: slug.value,
      now: NOW,
    });
    await orgs.save(org);
    const before = org.snapshot.authzEpoch;

    const result = await new RevokeOrgTokensUseCase(
      orgs,
      passthroughUow,
      revocations,
    ).execute({ orgId: org.id, reason: 'mass_revocation' });

    expect(result).toEqual({ found: true, epoch: before + 1 });
    expect(revocations.issued).toEqual([
      {
        kind: 'org',
        subjectId: org.id,
        minVersion: before + 1,
        reason: 'mass_revocation',
      },
    ]);
  });

  it('an unknown org → found: false, nothing issued', async () => {
    const revocations = new RecordingRevocationIssuer();

    const result = await new RevokeOrgTokensUseCase(
      new InMemoryOrganizations(),
      passthroughUow,
      revocations,
    ).execute({ orgId: '01900000-0000-7000-8000-000000000009', reason: 'x' });

    expect(result).toEqual({ found: false });
    expect(revocations.issued).toEqual([]);
  });
});
