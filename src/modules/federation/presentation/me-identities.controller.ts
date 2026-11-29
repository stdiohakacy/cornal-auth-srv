import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { FederationErrorCode } from '#src/contracts/error-codes.js';
import {
  type IdentitiesResponse,
  IdentitiesResponseSchema,
  IdentityIdParamSchema,
  type StartLinkResponse,
  StartLinkResponseSchema,
} from '#src/contracts/federation.schemas.js';
import type { AccessClaims } from '#src/modules/session/application/ports.js';
import { AccessTokenGuard } from '#src/modules/session/presentation/access-token.guard.js';
import { CurrentAuth } from '#src/modules/session/presentation/current-auth.decorator.js';
import {
  ApiErrors,
  ApiResult,
} from '#src/shared/infrastructure/http/openapi/api-docs.js';
import { unwrap } from '#src/shared/infrastructure/http/unwrap.js';
import { AppThrottlerGuard } from '#src/shared/infrastructure/throttling/app-throttler.guard.js';
import { RATE_LIMITS } from '#src/shared/infrastructure/throttling/rate-limits.js';
import { ListIdentitiesUseCase } from '../application/list-identities.use-case.js';
import { StartGoogleAuthorizationUseCase } from '../application/start-google-authorization.use-case.js';
import { UnlinkIdentityUseCase } from '../application/unlink-identity.use-case.js';
import { OIDC_COOKIE_NAME, oidcCookieOptions } from './oidc-cookie.js';

/** The signed-in user's linked sign-in methods (`api` role). */
@Controller('iam/me/identities')
@UseGuards(AppThrottlerGuard, AccessTokenGuard)
@Throttle(RATE_LIMITS.meSessions)
@SkipThrottle({ email: true, ipEmail: true })
export class MeIdentitiesController {
  constructor(
    private readonly listUseCase: ListIdentitiesUseCase,
    private readonly startUseCase: StartGoogleAuthorizationUseCase,
    private readonly unlinkUseCase: UnlinkIdentityUseCase,
  ) {}

  @Get()
  @ApiResult(IdentitiesResponseSchema)
  async list(@CurrentAuth() auth: AccessClaims): Promise<IdentitiesResponse> {
    const listing = await this.listUseCase.execute({ userId: auth.sub });
    return {
      hasPassword: listing.hasPassword,
      identities: listing.identities.map((identity) => ({
        ...identity,
        linkedAt: identity.linkedAt.toISOString(),
        lastUsedAt: identity.lastUsedAt?.toISOString() ?? null,
      })),
    };
  }

  /** Step-up: the session must have signed in within the last 10 minutes. Then navigate to the URL. */
  @Post('google')
  @HttpCode(HttpStatus.OK)
  @ApiResult(StartLinkResponseSchema)
  @ApiErrors(
    FederationErrorCode.ReauthRequired,
    FederationErrorCode.ProviderDisabled,
  )
  async link(
    @CurrentAuth() auth: AccessClaims,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StartLinkResponse> {
    const started = unwrap(
      await this.startUseCase.execute({
        intent: { kind: 'link', userId: auth.sub },
        authTime: auth.authTime,
      }),
    );
    res.cookie(OIDC_COOKIE_NAME, started.binding, oidcCookieOptions());
    return { authorizationUrl: started.authorizationUrl };
  }

  @Delete(':identityId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiErrors(
    FederationErrorCode.IdentityNotFound,
    FederationErrorCode.LastLoginMethod,
  )
  async unlink(
    @CurrentAuth() auth: AccessClaims,
    @Param('identityId', { schema: IdentityIdParamSchema }) identityId: string,
  ): Promise<void> {
    unwrap(await this.unlinkUseCase.execute({ userId: auth.sub, identityId }));
  }
}
