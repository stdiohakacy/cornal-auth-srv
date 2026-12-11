import { parseId } from '#src/shared/domain/id.js';
import type { Organization } from '../domain/organization.js';
import type { OrganizationRepository } from './ports.js';

/** Loads an organization from an id given as a string; a malformed id reads as not found. */
export async function findOrganizationById(
  orgs: OrganizationRepository,
  rawId: string,
): Promise<Organization | undefined> {
  const id = parseId<'Organization'>(rawId);
  return id === undefined ? undefined : orgs.findById(id);
}
