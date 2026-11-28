import { z } from 'zod';

/** Internal contract for authz-agents loading the live revocation set. Pure Zod. */
export const RevocationEntrySchema = z.strictObject({
  kind: z.enum(['user', 'session', 'membership', 'org']),
  subjectId: z.string(),
  /** Tokens below this version are stale; null = revoked outright. */
  minVersion: z.number().int().nullable(),
  expiresAt: z.string(),
});
export type RevocationEntry = z.infer<typeof RevocationEntrySchema>;

export const RevocationSnapshotResponseSchema = z.strictObject({
  generatedAt: z.string(),
  entries: z.array(RevocationEntrySchema),
});
export type RevocationSnapshotResponse = z.infer<
  typeof RevocationSnapshotResponseSchema
>;
