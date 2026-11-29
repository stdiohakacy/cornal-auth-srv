import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import {
  type AuditPageResponse,
  AuditPageResponseSchema,
  type AuditQuery,
  AuditQuerySchema,
} from '#src/contracts/audit.schemas.js';
import { AuditErrorCode } from '#src/contracts/error-codes.js';
import { OrgIdParamSchema } from '#src/contracts/organization.schemas.js';
import { PermissionsGuard } from '#src/modules/access-control/presentation/permissions.guard.js';
import { RequirePermissions } from '#src/modules/access-control/presentation/require-permissions.decorator.js';
import { AccessTokenGuard } from '#src/modules/session/presentation/access-token.guard.js';
import { definedProps } from '#src/shared/domain/defined-props.js';
import {
  ApiErrors,
  ApiResult,
} from '#src/shared/infrastructure/http/openapi/api-docs.js';
import { unwrap } from '#src/shared/infrastructure/http/unwrap.js';
import { AppThrottlerGuard } from '#src/shared/infrastructure/throttling/app-throttler.guard.js';
import { RATE_LIMITS } from '#src/shared/infrastructure/throttling/rate-limits.js';
import { ListOrgAuditUseCase } from '../application/list-org-audit.use-case.js';

/** The org's audit log (`api` role). PermissionsGuard also checks token `org` === `:orgId`. */
@Controller('iam/orgs/:orgId/audit')
@UseGuards(AppThrottlerGuard, AccessTokenGuard, PermissionsGuard)
@Throttle(RATE_LIMITS.audit)
@SkipThrottle({ email: true, ipEmail: true })
export class OrgAuditController {
  constructor(private readonly listAudit: ListOrgAuditUseCase) {}

  @Get()
  @RequirePermissions('audit:read')
  @ApiResult(AuditPageResponseSchema)
  @ApiErrors(AuditErrorCode.InvalidCursor)
  async list(
    @Param('orgId', { schema: OrgIdParamSchema }) orgId: string,
    @Query({ schema: AuditQuerySchema }) query: AuditQuery,
  ): Promise<AuditPageResponse> {
    const page = unwrap(
      await this.listAudit.execute({ orgId, ...definedProps(query) }),
    );
    return {
      entries: page.entries.map((entry) => ({
        ...entry,
        occurredAt: entry.occurredAt.toISOString(),
      })),
      nextCursor: page.nextCursor,
    };
  }
}
