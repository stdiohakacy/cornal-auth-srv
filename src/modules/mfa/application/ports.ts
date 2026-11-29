import type {
  MfaFactor,
  MfaFactorId,
  SealedTotpSecret,
} from '../domain/mfa-factor.js';

export const MFA_FACTOR_REPOSITORY = Symbol('MFA_FACTOR_REPOSITORY');
export interface MfaFactorRepository {
  confirmedOf(userId: string): Promise<MfaFactor | undefined>;
  pendingOf(userId: string): Promise<MfaFactor | undefined>;
  deletePendingOf(userId: string): Promise<void>;
  save(factor: MfaFactor): Promise<void>;
  /** Deletes the row (and tracks the aggregate so its events are pulled). */
  remove(factor: MfaFactor): Promise<void>;
  /** Anti-replay: true only if `step` is newer than the last accepted step. */
  consumeStep(factorId: MfaFactorId, step: number): Promise<boolean>;
}

export const RECOVERY_CODE_REPOSITORY = Symbol('RECOVERY_CODE_REPOSITORY');
export interface RecoveryCodeRepository {
  replaceAll(userId: string, hashes: readonly Uint8Array[]): Promise<void>;
  /** Single use: true only the first time an unused code is presented. */
  consume(userId: string, hash: Uint8Array): Promise<boolean>;
  remaining(userId: string): Promise<number>;
}

export const MFA_SECRETS = Symbol('MFA_SECRETS');
/** AES-GCM bound to the user id (SecretBox). */
export interface MfaSecrets {
  seal(plaintext: Uint8Array, userId: string): SealedTotpSecret;
  open(sealed: SealedTotpSecret, userId: string): Uint8Array;
}

export const RECOVERY_CODES = Symbol('RECOVERY_CODES');
/** Generates and keyed-hashes recovery codes (RecoveryCodeHasher). */
export interface RecoveryCodes {
  generate(count: number): string[];
  hash(input: string): Uint8Array;
}

export const MFA_ACCOUNT_LABEL = Symbol('MFA_ACCOUNT_LABEL');
/** The account name shown in authenticator apps (the user's email). */
export interface MfaAccountLabel {
  emailOf(userId: string): Promise<string | undefined>;
}

export const USER_TOKEN_REVOKER = Symbol('USER_TOKEN_REVOKER');
/** identity's RevokeUserTokensUseCase: tokenVersion++ and a `user` revocation, in the caller's tx. */
export interface UserTokenRevoker {
  revoke(userId: string, reason: string): Promise<void>;
}
