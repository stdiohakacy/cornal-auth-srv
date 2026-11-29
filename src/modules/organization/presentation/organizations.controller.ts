import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  type CreateOrganizationRequest,
  CreateOrganizationRequestSchema,
  type MemberListResponse,
  MemberListResponseSchema,
  OrgIdParamSchema,
  type OrganizationListResponse,
  OrganizationListResponseSchema,
  type OrganizationSummary,
  OrganizationSummarySchema,
  type UpdateOrgSettingsRequest,
  UpdateOrgSettingsRequestSchema,
} from '#src/contracts/organization.schemas.js';
import { unwrap } from '#src/shared/infrastructure/http/unwrap.js';
import { PermissionsGuard } from '#src/modules/access-control/presentation/permissions.guard.js';
import { RequirePermissions } from '#src/modules/access-control/presentation/require-permissions.decorator.js';
import type { AccessClaims } from '#src/modules/session/application/ports.js';
import { AccessTokenGuard } from '#src/modules/session/presentation/access-token.guard.js';
import { CurrentAuth } from '#src/modules/session/presentation/current-auth.decorator.js';
import { OrgErrorCode } from '#src/contracts/error-codes.js';
import {
  ApiErrors,
  ApiResult,
} from '#src/shared/infrastructure/http/openapi/api-docs.js';
import { CreateOrganizationUseCase } from '../application/create-organization.use-case.js';
import { ListMembersUseCase } from '../application/list-members.use-case.js';
import { ListMyOrganizationsUseCase } from '../application/list-my-organizations.use-case.js';
import { UpdateOrgSettingsUseCase } from '../application/update-org-settings.use-case.js';

@Controller('iam')
@UseGuards(AccessTokenGuard)
export class OrganizationsController {
  constructor(
    private readonly createOrganization: CreateOrganizationUseCase,
    private readonly listMyOrganizations: ListMyOrganizationsUseCase,
    private readonly listMembers: ListMembersUseCase,
    private readonly updateSettings: UpdateOrgSettingsUseCase,
  ) {}

  @Post('orgs')
  @ApiResult(OrganizationSummarySchema)
  @ApiErrors(
    OrgErrorCode.EmailNotVerified,
    OrgErrorCode.InvalidSlug,
    OrgErrorCode.SlugTaken,
  )
  async create(
    @CurrentAuth() auth: AccessClaims,
    @Body({ schema: CreateOrganizationRequestSchema })
    body: CreateOrganizationRequest,
  ): Promise<OrganizationSummary> {
    const created = unwrap(
      await this.createOrganization.execute({ userId: auth.sub, ...body }),
    );
    return {
      id: created.orgId,
      slug: created.slug,
      name: created.name,
      roles: ['owner'],
    };
  }

  @Get('me/organizations')
  @ApiResult(OrganizationListResponseSchema)
  async mine(
    @CurrentAuth() auth: AccessClaims,
  ): Promise<OrganizationListResponse> {
    const rows = await this.listMyOrganizations.execute({ userId: auth.sub });
    return {
      organizations: rows.map((r) => ({
        id: r.orgId,
        slug: r.slug,
        name: r.name,
        roles: [...r.roleKeys],
      })),
    };
  }

  @Get('orgs/:orgId/members')
  @UseGuards(PermissionsGuard)
  @RequirePermissions('member:read')
  @ApiResult(MemberListResponseSchema)
  async members(
    @Param('orgId', { schema: OrgIdParamSchema }) orgId: string,
  ): Promise<MemberListResponse> {
    const members = await this.listMembers.execute({ orgId });
    return { members: members.map((m) => ({ ...m, roles: [...m.roles] })) };
  }

  /** Turning `mfaRequired` on evicts org tokens of sessions that did not prove a second factor. */
  @Patch('orgs/:orgId/settings')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(PermissionsGuard)
  @RequirePermissions('org:manage')
  async settings(
    @Param('orgId', { schema: OrgIdParamSchema }) orgId: string,
    @Body({ schema: UpdateOrgSettingsRequestSchema })
    body: UpdateOrgSettingsRequest,
  ): Promise<void> {
    await this.updateSettings.execute({ orgId, ...body });
  }
}
