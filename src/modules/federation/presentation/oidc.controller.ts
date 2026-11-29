import {
  Controller,
  Get,
  Inject,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { APP_CONFIG, type AppConfig } from '#src/config/env.schema.js';
import { FederationErrorCode } from '#src/contracts/error-codes.js';
import {
  type OidcCallbackQuery,
  OidcCallbackQuerySchema,
} from '#src/contracts/federation.schemas.js';
import {
  REFRESH_COOKIE_NAME,
  refreshCookieOptions,
} from '#src/modules/session/presentation/refresh-cookie.js';
import { ApiErrors } from '#src/shared/infrastructure/http/openapi/api-docs.js';
import { unwrap } from '#src/shared/infrastructure/http/unwrap.js';
import { AppThrottlerGuard } from '#src/shared/infrastructure/throttling/app-throttler.guard.js';
import { RATE_LIMITS } from '#src/shared/infrastructure/throttling/rate-limits.js';
import { CompleteGoogleAuthorizationUseCase } from '../application/complete-google-authorization.use-case.js';
import { StartGoogleAuthorizationUseCase } from '../application/start-google-authorization.use-case.js';
import {
  OIDC_COOKIE_NAME,
  OIDC_COOKIE_OPTIONS,
  oidcCookieOptions,
  readOidcCookie,
} from './oidc-cookie.js';

/**
 * Browser-only Google sign-in (`login` role). Both routes answer with redirects: to Google, then
 * to OIDC_RESULT_URL. Tokens never travel in a URL: the refresh cookie is set here and the frontend
 * calls /auth/refresh; an MFA challenge id goes in the fragment (never sent to a server).
 */
@Controller('auth/oidc/google')
@UseGuards(AppThrottlerGuard)
@Throttle(RATE_LIMITS.oidc)
@SkipThrottle({ email: true, ipEmail: true })
export class OidcController {
  constructor(
    private readonly startUseCase: StartGoogleAuthorizationUseCase,
    private readonly completeUseCase: CompleteGoogleAuthorizationUseCase,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get('start')
  @ApiErrors(FederationErrorCode.ProviderDisabled)
  async start(@Res() res: Response): Promise<void> {
    const started = unwrap(
      await this.startUseCase.execute({ intent: { kind: 'login' } }),
    );
    res.cookie(OIDC_COOKIE_NAME, started.binding, oidcCookieOptions());
    res.redirect(302, started.authorizationUrl);
  }

  @Get('callback')
  async callback(
    @Query({ schema: OidcCallbackQuerySchema }) query: OidcCallbackQuery,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.completeUseCase.execute({
      state: query.state,
      code: query.code,
      providerError: query.error,
      binding: readOidcCookie(req.headers.cookie),
      ip: req.ip ?? null,
      userAgent: req.header('user-agent') ?? null,
    });
    res.clearCookie(OIDC_COOKIE_NAME, OIDC_COOKIE_OPTIONS);
    const target = new URL(this.config.OIDC_RESULT_URL);
    if (!result.ok) {
      target.searchParams.set('error', result.error.code);
    } else if (result.value.kind === 'linked') {
      target.searchParams.set('linked', 'google');
    } else if (result.value.outcome.kind === 'mfa_challenge') {
      const { challengeId, expiresInSeconds } = result.value.outcome;
      target.hash = new URLSearchParams({
        mfaChallenge: challengeId,
        expiresIn: String(expiresInSeconds),
      }).toString();
    } else {
      const { tokens } = result.value.outcome;
      res.cookie(
        REFRESH_COOKIE_NAME,
        tokens.refreshToken,
        refreshCookieOptions(tokens.refreshMaxAgeSeconds),
      );
    }
    res.redirect(302, target.toString());
  }
}
