import { Module } from '@nestjs/common';
import { ThrottlingModule } from '#src/shared/infrastructure/throttling/throttling.module.js';
import { SessionGuardModule } from '../session/session-guard.module.js';
import { MfaCoreModule } from './mfa-core.module.js';
import { MeMfaController } from './presentation/me-mfa.controller.js';

/** `api` role: the signed-in user's MFA endpoints. */
@Module({
  imports: [MfaCoreModule, SessionGuardModule, ThrottlingModule],
  controllers: [MeMfaController],
})
export class MfaApiModule {}
