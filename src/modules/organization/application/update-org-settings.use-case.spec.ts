import { RecordingRevocationIssuer } from '#src/shared/application/revocation.test-support.js';
import { Organization } from '../domain/organization.js';
import { Slug } from '../domain/slug.js';
import {
  InMemoryOrganizations,
  NOW,
  passthroughUow,
} from './organization.test-support.js';
import { UpdateOrgSettingsUseCase } from './update-org-settings.use-case.js';

async function setup() {
  const orgs = new InMemoryOrganizations();
  const revocations = new RecordingRevocationIssuer();
  const slug = Slug.create('acme');
  if (!slug.ok) throw new Error('slug');
  const org = Organization.create({ name: 'Acme', slug: slug.value, now: NOW });
  await orgs.save(org);
  return {
    org,
    revocations,
    useCase: new UpdateOrgSettingsUseCase(orgs, passthroughUow, revocations),
  };
}

describe('UpdateOrgSettingsUseCase', () => {
  it('enabling bumps the epoch and issues an org revocation', async () => {
    const { org, revocations, useCase } = await setup();

    await useCase.execute({ orgId: org.id, mfaRequired: true });

    expect(org.snapshot.mfaRequired).toBe(true);
    expect(revocations.issued).toEqual([
      { kind: 'org', subjectId: org.id, minVersion: 1, reason: 'mfa_required' },
    ]);
  });

  it('disabling only flips the flag', async () => {
    const { org, revocations, useCase } = await setup();
    await useCase.execute({ orgId: org.id, mfaRequired: true });

    await useCase.execute({ orgId: org.id, mfaRequired: false });

    expect(org.snapshot.mfaRequired).toBe(false);
    expect(revocations.issued).toHaveLength(1);
  });

  it('same value is a no-op', async () => {
    const { org, revocations, useCase } = await setup();
    const version = org.version;

    await useCase.execute({ orgId: org.id, mfaRequired: false });

    expect(org.version).toBe(version);
    expect(revocations.issued).toEqual([]);
  });
});
