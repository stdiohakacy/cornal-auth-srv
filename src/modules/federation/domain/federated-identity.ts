import { AggregateRoot } from '#src/shared/domain/aggregate-root.js';
import {
  createEvent,
  type DomainEvent,
} from '#src/shared/domain/domain-event.js';
import { newId, type Id } from '#src/shared/domain/id.js';

export type FederatedIdentityId = Id<'FederatedIdentity'>;
export type Provider = 'google';

export type FederatedIdentityProps = {
  userId: string;
  provider: Provider;
  /** The provider's stable `sub`. */
  subject: string;
  /** Last profile the provider sent (informational; matching uses `subject`). */
  email: string | null;
  emailVerified: boolean;
  linkedAt: Date;
  lastUsedAt: Date | null;
};

export type FederatedIdentityEvent =
  | DomainEvent<
      'federation.identity.linked',
      { userId: string; provider: Provider; auto: boolean }
    >
  | DomainEvent<
      'federation.identity.unlinked',
      { userId: string; provider: Provider }
    >;

/** A provider account (`identities` row) that can sign in as one user. */
export class FederatedIdentity extends AggregateRoot<
  FederatedIdentityId,
  FederatedIdentityProps,
  FederatedIdentityEvent
> {
  private constructor(
    id: FederatedIdentityId,
    props: FederatedIdentityProps,
    version: number,
  ) {
    super(id, props, version);
  }

  /** `auto`: linked by rule 2 (both emails verified) rather than by the user from settings. */
  static link(input: {
    readonly userId: string;
    readonly provider: Provider;
    readonly subject: string;
    readonly email: string | null;
    readonly emailVerified: boolean;
    readonly auto: boolean;
    readonly now: Date;
  }): FederatedIdentity {
    const identity = new FederatedIdentity(
      newId<'FederatedIdentity'>(),
      {
        userId: input.userId,
        provider: input.provider,
        subject: input.subject,
        email: input.email,
        emailVerified: input.emailVerified,
        linkedAt: input.now,
        lastUsedAt: null,
      },
      0,
    );
    identity.raise(
      createEvent({
        type: 'federation.identity.linked',
        aggregateType: 'FederatedIdentity',
        aggregateId: identity.id,
        payload: {
          userId: input.userId,
          provider: input.provider,
          auto: input.auto,
        },
        occurredAt: input.now,
      }),
    );
    return identity;
  }

  /** `version` 1 = stored. `identities` has no version column (profile updates are last-write-wins). */
  static reconstitute(
    id: FederatedIdentityId,
    props: FederatedIdentityProps,
  ): FederatedIdentity {
    return new FederatedIdentity(id, props, 1);
  }

  get userId(): string {
    return this.props.userId;
  }

  get provider(): Provider {
    return this.props.provider;
  }

  get snapshot(): Readonly<FederatedIdentityProps> {
    return this.props;
  }

  recordSignIn(input: {
    readonly email: string | null;
    readonly emailVerified: boolean;
    readonly now: Date;
  }): void {
    this.props.email = input.email;
    this.props.emailVerified = input.emailVerified;
    this.props.lastUsedAt = input.now;
  }

  /** The repository deletes the row; the event (audit, P10) records who and when. */
  unlink(now: Date): void {
    this.raise(
      createEvent({
        type: 'federation.identity.unlinked',
        aggregateType: 'FederatedIdentity',
        aggregateId: this.id,
        payload: { userId: this.props.userId, provider: this.props.provider },
        occurredAt: now,
      }),
    );
  }
}
