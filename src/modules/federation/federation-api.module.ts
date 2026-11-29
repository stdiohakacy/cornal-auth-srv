import { Module } from '@nestjs/common';
import { ThrottlingModule } from '#src/shared/infrastructure/throttling/throttling.module.js';
import { SessionGuardModule } from '../session/session-guard.module.js';
import { FederationCoreModule } from './federation-core.module.js';
import { MeIdentitiesController } from './presentation/me-identities.controller.js';

/** `api` role: list / link / unlink the signed-in user's identities. */
@Module({
  imports: [FederationCoreModule, SessionGuardModule, ThrottlingModule],
  controllers: [MeIdentitiesController],
})
export class FederationApiModule {}
