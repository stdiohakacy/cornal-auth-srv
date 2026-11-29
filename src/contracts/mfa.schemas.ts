import { z } from 'zod';

/** MFA (TOTP) contracts for `/iam/me/mfa`. Pure Zod, shared with the frontend later. */
export const TotpEnrollmentResponseSchema = z.strictObject({
  factorId: z.string(),
  /** Render as a QR code; authenticator apps import it. */
  otpauthUri: z.string(),
  /** base32 secret for manual entry. */
  secret: z.string(),
});
export type TotpEnrollmentResponse = z.infer<
  typeof TotpEnrollmentResponseSchema
>;

export const ConfirmTotpRequestSchema = z.strictObject({
  code: z.string().regex(/^\d{6}$/, 'a 6-digit code'),
});
export type ConfirmTotpRequest = z.infer<typeof ConfirmTotpRequestSchema>;

export const RecoveryCodesResponseSchema = z.strictObject({
  /** Shown once: store them somewhere safe. Each works a single time. */
  recoveryCodes: z.array(z.string()),
});
export type RecoveryCodesResponse = z.infer<typeof RecoveryCodesResponseSchema>;

export const MfaStatusResponseSchema = z.strictObject({
  totp: z.enum(['none', 'pending', 'enabled']),
  recoveryCodesRemaining: z.number().int(),
});
export type MfaStatusResponse = z.infer<typeof MfaStatusResponseSchema>;

/** Step-up for disabling MFA: a current TOTP code or an unused recovery code. */
export const DisableTotpRequestSchema = z.union([
  z.strictObject({ code: z.string().regex(/^\d{6}$/, 'a 6-digit code') }),
  z.strictObject({ recoveryCode: z.string().min(1).max(64) }),
]);
export type DisableTotpRequest = z.infer<typeof DisableTotpRequestSchema>;
