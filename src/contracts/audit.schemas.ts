import { z } from 'zod';

/** `GET /iam/orgs/:orgId/audit` (`audit:read`). Pure Zod. */
export const AuditQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  /** `nextCursor` of the previous page, as returned. */
  cursor: z.string().min(1).max(512).optional(),
});
export type AuditQuery = z.infer<typeof AuditQuerySchema>;

export const AuditPageResponseSchema = z.strictObject({
  entries: z.array(
    z.strictObject({
      id: z.string(),
      occurredAt: z.string(),
      action: z.string(),
      outcome: z.enum(['success', 'failure']),
      actorUserId: z.string().nullable(),
      subjectUserId: z.string().nullable(),
      ip: z.string().nullable(),
      userAgent: z.string().nullable(),
      metadata: z.record(z.string(), z.unknown()),
    }),
  ),
  /** Null on the last page. */
  nextCursor: z.string().nullable(),
});
export type AuditPageResponse = z.infer<typeof AuditPageResponseSchema>;
