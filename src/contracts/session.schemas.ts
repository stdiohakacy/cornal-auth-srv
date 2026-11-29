import { z } from 'zod';
import { EmailInputSchema, PasswordInputSchema } from './common.schemas.js';

/** Contracts for /auth session endpoints. Pure Zod: shareable with the frontend. */
export const LoginRequestSchema = z.strictObject({
  email: EmailInputSchema,
  password: PasswordInputSchema,
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

/** Web clients send nothing (HttpOnly cookie); mobile clients send the token in the body. */
export const RefreshRequestSchema = z
  .strictObject({ refreshToken: z.string().max(200).optional() })
  .optional();
export type RefreshRequest = z.infer<typeof RefreshRequestSchema>;

export const TokenResponseSchema = z.strictObject({
  accessToken: z.string(),
  tokenType: z.literal('Bearer'),
  expiresIn: z.number().int().positive(),
  /** Only for `X-Client-Type: mobile`; web clients get an HttpOnly cookie instead. */
  refreshToken: z.string().optional(),
});
export type TokenResponse = z.infer<typeof TokenResponseSchema>;

/** Password accepted, second factor pending: finish with POST /auth/mfa/verify. No tokens yet. */
export const MfaChallengeResponseSchema = z.strictObject({
  mfaRequired: z.literal(true),
  challengeId: z.string(),
  /** Seconds the challenge stays valid (5 attempts at most). */
  expiresIn: z.number().int().positive(),
});
export type MfaChallengeResponse = z.infer<typeof MfaChallengeResponseSchema>;

export const LoginResponseSchema = z.union([
  TokenResponseSchema,
  MfaChallengeResponseSchema,
]);
export type LoginResponse = z.infer<typeof LoginResponseSchema>;

const ChallengeIdSchema = z.string().min(1).max(128);
export const VerifyMfaRequestSchema = z.union([
  z.strictObject({
    challengeId: ChallengeIdSchema,
    code: z.string().regex(/^\d{6}$/, 'a 6-digit code'),
  }),
  z.strictObject({
    challengeId: ChallengeIdSchema,
    recoveryCode: z.string().min(1).max(64),
  }),
]);
export type VerifyMfaRequest = z.infer<typeof VerifyMfaRequestSchema>;

export const SessionInfoResponseSchema = z.strictObject({
  userId: z.string(),
  sessionId: z.string(),
  authTime: z.string(),
  amr: z.array(z.string()),
});
export type SessionInfoResponse = z.infer<typeof SessionInfoResponseSchema>;

export const SessionIdParamSchema = z.uuid();

export const SessionListResponseSchema = z.strictObject({
  sessions: z.array(
    z.strictObject({
      id: z.string(),
      current: z.boolean(),
      createdAt: z.string(),
      lastActiveAt: z.string(),
      ip: z.string().nullable(),
      /** Raw User-Agent; rendering ("Chrome on macOS") is left to the client. */
      userAgent: z.string().nullable(),
    }),
  ),
});
export type SessionListResponse = z.infer<typeof SessionListResponseSchema>;
