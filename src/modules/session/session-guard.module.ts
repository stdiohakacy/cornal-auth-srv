import { Module } from '@nestjs/common';
import { RevocationFeedModule } from '../revocation/revocation-feed.module.js';
import { AccessTokenGuard } from './presentation/access-token.guard.js';
import { JwksController } from './presentation/jwks.controller.js';
import { SessionCoreModule } from './session-core.module.js';

/** AccessTokenGuard for any module with protected routes (identity /iam/me, session /iam/me/sessions). */
@Module({
  imports: [SessionCoreModule, RevocationFeedModule],
  providers: [AccessTokenGuard],
  // guards are re-created in each importing module: re-export everything they inject
  exports: [AccessTokenGuard, SessionCoreModule, RevocationFeedModule],
})
export class SessionGuardModule {}

/** Public JWKS. Its own module so roles composed together register the route once. */
@Module({
  imports: [SessionCoreModule],
  controllers: [JwksController],
})
export class JwksModule {}
