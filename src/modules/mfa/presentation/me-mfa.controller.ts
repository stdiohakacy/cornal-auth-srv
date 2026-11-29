import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { MfaErrorCode } from '#src/contracts/error-codes.js';
import {
  type ConfirmTotpRequest,
  ConfirmTotpRequestSchema,
  type DisableTotpRequest,
  DisableTotpRequestSchema,
  type MfaStatusResponse,
  MfaStatusResponseSchema,
  type RecoveryCodesResponse,
  RecoveryCodesResponseSchema,
  type TotpEnrollmentResponse,
  TotpEnrollmentResponseSchema,
} from '#src/contracts/mfa.schemas.js';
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
import { ConfirmTotpEnrollmentUseCase } from '../application/confirm-totp-enrollment.use-case.js';
import { DisableTotpUseCase } from '../application/disable-totp.use-case.js';
import { GetMfaStatusUseCase } from '../application/get-mfa-status.use-case.js';
import { StartTotpEnrollmentUseCase } from '../application/start-totp-enrollment.use-case.js';

/** The signed-in user's second factor (`api` role). */
@Controller('iam/me/mfa')
@UseGuards(AppThrottlerGuard, AccessTokenGuard)
export class MeMfaController {
  constructor(
    private readonly startEnrollment: StartTotpEnrollmentUseCase,
    private readonly confirmEnrollment: ConfirmTotpEnrollmentUseCase,
    private readonly status: GetMfaStatusUseCase,
    private readonly disableTotp: DisableTotpUseCase,
  ) {}

  @Get()
  @SkipThrottle()
  @ApiResult(MfaStatusResponseSchema)
  get(@CurrentAuth() auth: AccessClaims): Promise<MfaStatusResponse> {
    return this.status.execute({ userId: auth.sub });
  }

  @Post('totp')
  @HttpCode(HttpStatus.CREATED)
  @Throttle(RATE_LIMITS.mfaEnroll)
  @SkipThrottle({ email: true, ipEmail: true })
  @ApiResult(TotpEnrollmentResponseSchema)
  @ApiErrors(MfaErrorCode.AlreadyEnrolled)
  async enroll(
    @CurrentAuth() auth: AccessClaims,
  ): Promise<TotpEnrollmentResponse> {
    return unwrap(await this.startEnrollment.execute({ userId: auth.sub }));
  }

  @Post('totp/confirm')
  @HttpCode(HttpStatus.OK)
  @Throttle(RATE_LIMITS.mfaConfirm)
  @SkipThrottle({ email: true, ipEmail: true })
  @ApiResult(RecoveryCodesResponseSchema)
  @ApiErrors(MfaErrorCode.NotEnrolled, MfaErrorCode.InvalidCode)
  async confirm(
    @CurrentAuth() auth: AccessClaims,
    @Body({ schema: ConfirmTotpRequestSchema }) body: ConfirmTotpRequest,
  ): Promise<RecoveryCodesResponse> {
    return unwrap(
      await this.confirmEnrollment.execute({
        userId: auth.sub,
        code: body.code,
      }),
    );
  }

  /** Step-up with a current code; every access token of the user goes stale. */
  @Delete('totp')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle(RATE_LIMITS.mfaConfirm)
  @SkipThrottle({ email: true, ipEmail: true })
  @ApiErrors(MfaErrorCode.NotEnrolled, MfaErrorCode.InvalidCode)
  async disable(
    @CurrentAuth() auth: AccessClaims,
    @Body({ schema: DisableTotpRequestSchema }) body: DisableTotpRequest,
  ): Promise<void> {
    unwrap(
      await this.disableTotp.execute(
        'code' in body
          ? { userId: auth.sub, code: body.code }
          : { userId: auth.sub, recoveryCode: body.recoveryCode },
      ),
    );
  }
}
