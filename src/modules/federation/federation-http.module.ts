import { Module } from '@nestjs/common';
import { ThrottlingModule } from '#src/shared/infrastructure/throttling/throttling.module.js';
import { FederationCoreModule } from './federation-core.module.js';
import { OidcController } from './presentation/oidc.controller.js';

/** `login` role: the public Google sign-in redirects. */
@Module({
  imports: [FederationCoreModule, ThrottlingModule],
  controllers: [OidcController],
})
export class FederationHttpModule {}
