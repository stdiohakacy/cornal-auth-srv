import { AggregateRoot } from '#src/shared/domain/aggregate-root.js';
import {
  createEvent,
  type DomainEvent,
} from '#src/shared/domain/domain-event.js';
import { invariant } from '#src/shared/domain/guard.js';
import { newId, type Id } from '#src/shared/domain/id.js';

export type MfaFactorId = Id<'MfaFactor'>;

/** The TOTP secret as stored: AES-GCM ciphertext and the key it was sealed with. */
export type SealedTotpSecret = {
  readonly keyId: string;
  readonly ciphertext: Uint8Array;
};

export type MfaFactorProps = {
  userId: string;
  keyId: string;
  ciphertext: Uint8Array;
  confirmedAt: Date | null;
  createdAt: Date;
};

export const MFA_TOTP_ENROLLED = 'mfa.totp.enrolled';
export const MFA_TOTP_DISABLED = 'mfa.totp.disabled';
export type MfaFactorEvent = DomainEvent<
  typeof MFA_TOTP_ENROLLED | typeof MFA_TOTP_DISABLED,
  { userId: string; factorId: string }
>;

/** A TOTP factor: pending until the user proves it with a first code, then confirmed for good. */
export class MfaFactor extends AggregateRoot<
  MfaFactorId,
  MfaFactorProps,
  MfaFactorEvent
> {
  private constructor(id: MfaFactorId, props: MfaFactorProps, version: number) {
    super(id, props, version);
  }

  static enroll(input: {
    readonly userId: string;
    readonly keyId: string;
    readonly ciphertext: Uint8Array;
    readonly now: Date;
  }): MfaFactor {
    return new MfaFactor(
      newId<'MfaFactor'>(),
      {
        userId: input.userId,
        keyId: input.keyId,
        ciphertext: input.ciphertext,
        confirmedAt: null,
        createdAt: input.now,
      },
      0,
    );
  }

  /** `version` 1 = stored. mfa_factors has no version column: writes are guarded per statement. */
  static reconstitute(id: MfaFactorId, props: MfaFactorProps): MfaFactor {
    return new MfaFactor(id, props, 1);
  }

  get userId(): string {
    return this.props.userId;
  }

  get confirmed(): boolean {
    return this.props.confirmedAt !== null;
  }

  get confirmedAt(): Date | null {
    return this.props.confirmedAt;
  }

  get createdAt(): Date {
    return this.props.createdAt;
  }

  get sealed(): SealedTotpSecret {
    return { keyId: this.props.keyId, ciphertext: this.props.ciphertext };
  }

  confirm(now: Date): void {
    invariant(this.props.confirmedAt === null, 'MFA factor already confirmed');
    this.props.confirmedAt = now;
    this.raise(
      createEvent({
        type: MFA_TOTP_ENROLLED,
        aggregateType: 'MfaFactor',
        aggregateId: this.id,
        payload: { userId: this.props.userId, factorId: this.id },
        occurredAt: now,
      }),
    );
  }

  /** The repository deletes the row; the event (audit, P10) records who and when. */
  disable(now: Date): void {
    invariant(this.props.confirmedAt !== null, 'MFA factor not confirmed');
    this.raise(
      createEvent({
        type: MFA_TOTP_DISABLED,
        aggregateType: 'MfaFactor',
        aggregateId: this.id,
        payload: { userId: this.props.userId, factorId: this.id },
        occurredAt: now,
      }),
    );
  }
}
