import { AggregateRoot } from '#src/shared/domain/aggregate-root.js';
import {
  createEvent,
  type DomainEvent,
} from '#src/shared/domain/domain-event.js';
import { newId, type Id } from '#src/shared/domain/id.js';
import type { Slug } from './slug.js';

export type OrganizationId = Id<'Organization'>;
export type OrganizationStatus = 'active' | 'suspended';

export type OrganizationEvent =
  | DomainEvent<'organization.created', { slug: string }>
  | DomainEvent<
      'organization.settings_changed',
      { orgId: string; mfaRequired: boolean }
    >;

export type OrganizationProps = {
  slug: Slug;
  name: string;
  status: OrganizationStatus;
  /** Bumped when any role definition of the org changes: every token of the org becomes stale. */
  authzEpoch: number;
  mfaRequired: boolean;
  createdAt: Date;
};

export class Organization extends AggregateRoot<
  OrganizationId,
  OrganizationProps,
  OrganizationEvent
> {
  private constructor(
    id: OrganizationId,
    props: OrganizationProps,
    version: number,
  ) {
    super(id, props, version);
  }

  static create(input: { name: string; slug: Slug; now: Date }): Organization {
    const org = new Organization(
      newId<'Organization'>(),
      {
        slug: input.slug,
        name: input.name,
        status: 'active',
        authzEpoch: 0,
        mfaRequired: false,
        createdAt: input.now,
      },
      0,
    );
    org.raise(
      createEvent({
        type: 'organization.created',
        aggregateType: 'Organization',
        aggregateId: org.id,
        payload: { slug: input.slug.value },
        occurredAt: input.now,
      }),
    );
    return org;
  }

  static reconstitute(
    id: OrganizationId,
    props: OrganizationProps,
    version: number,
  ): Organization {
    return new Organization(id, props, version);
  }

  /** A role definition of this org changed: every token scoped to the org becomes stale. */
  bumpAuthzEpoch(): void {
    this.props.authzEpoch += 1;
  }

  /**
   * Org-wide MFA policy. Turning it on bumps the epoch: tokens minted for sessions without a
   * second factor go stale, and refresh/switch then refuse the org (orgAllowedFor).
   * Returns whether anything changed.
   */
  requireMfa(required: boolean): boolean {
    if (this.props.mfaRequired === required) return false;
    this.props.mfaRequired = required;
    if (required) this.bumpAuthzEpoch();
    this.raise(
      createEvent({
        type: 'organization.settings_changed',
        aggregateType: 'Organization',
        aggregateId: this.id,
        payload: { orgId: this.id, mfaRequired: required },
      }),
    );
    return true;
  }

  get snapshot(): Readonly<OrganizationProps> {
    return this.props;
  }
}
