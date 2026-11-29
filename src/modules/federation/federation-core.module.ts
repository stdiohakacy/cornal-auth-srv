import { AuditedEvents } from '#src/shared/infrastructure/persistence/audited-events.js';
import { Module, type OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { APP_CONFIG, type AppConfig } from '#src/config/env.schema.js';
import {
  AUDIT_RECORDER,
  CLOCK,
  UNIT_OF_WORK,
} from '#src/shared/application/ports.js';
import { provideClass } from '#src/shared/infrastructure/di/provide-class.js';
import { TransactionContext } from '#src/shared/infrastructure/persistence/transaction-context.js';
import { REDIS } from '#src/shared/infrastructure/redis/redis.module.js';
import { FindUserAccountUseCase } from '../identity/application/find-user-account.use-case.js';
import { RegisterFederatedUserUseCase } from '../identity/application/register-federated-user.use-case.js';
import { IdentityCoreModule } from '../identity/identity-core.module.js';
import { StartAuthenticatedSessionUseCase } from '../session/application/start-authenticated-session.use-case.js';
import { SessionCoreModule } from '../session/session-core.module.js';
import { CompleteGoogleAuthorizationUseCase } from './application/complete-google-authorization.use-case.js';
import { ListIdentitiesUseCase } from './application/list-identities.use-case.js';
import {
  FEDERATED_IDENTITY_REPOSITORY,
  OIDC_PROVIDER,
  OIDC_SECRETS,
  OIDC_STATES,
  type OidcProvider,
  SESSION_STARTER,
  type SessionStarter,
  USER_ACCOUNTS,
  type UserAccounts,
} from './application/ports.js';
import { StartGoogleAuthorizationUseCase } from './application/start-google-authorization.use-case.js';
import { UnlinkIdentityUseCase } from './application/unlink-identity.use-case.js';
import { disabledOidcProvider } from './infrastructure/disabled-oidc-provider.js';
import { GoogleOidcProvider } from './infrastructure/google-oidc-provider.js';
import { nodeOidcSecrets } from './infrastructure/pkce.js';
import { RedisOidcStateStore } from './infrastructure/redis-oidc-state-store.js';
import { TypeOrmFederatedIdentityRepository } from './infrastructure/typeorm-federated-identity.repository.js';

/** Google OIDC + linked identities (SD§3.5). Talks to identity and session through their façades. */
@Module({
  imports: [IdentityCoreModule, SessionCoreModule],
  providers: [
    provideClass(
      TypeOrmFederatedIdentityRepository,
      [DataSource, TransactionContext],
      FEDERATED_IDENTITY_REPOSITORY,
    ),
    provideClass(RedisOidcStateStore, [REDIS], OIDC_STATES),
    { provide: OIDC_SECRETS, useValue: nodeOidcSecrets },
    {
      provide: OIDC_PROVIDER,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): OidcProvider =>
        config.GOOGLE_OIDC_CLIENT_ID === undefined ||
        config.GOOGLE_OIDC_CLIENT_SECRET === undefined
          ? disabledOidcProvider
          : new GoogleOidcProvider({
              clientId: config.GOOGLE_OIDC_CLIENT_ID,
              clientSecret: config.GOOGLE_OIDC_CLIENT_SECRET,
              redirectUri: config.GOOGLE_OIDC_REDIRECT_URI,
              authorizationUrl: config.GOOGLE_OIDC_AUTHORIZATION_URL,
              tokenUrl: config.GOOGLE_OIDC_TOKEN_URL,
              jwksUrl: config.GOOGLE_OIDC_JWKS_URL,
            }),
    },
    {
      provide: USER_ACCOUNTS,
      inject: [FindUserAccountUseCase, RegisterFederatedUserUseCase],
      useFactory: (
        find: FindUserAccountUseCase,
        register: RegisterFederatedUserUseCase,
      ): UserAccounts => ({
        find: (by) => find.execute(by),
        registerFederated: (email) => register.execute({ email }),
      }),
    },
    {
      provide: SESSION_STARTER,
      inject: [StartAuthenticatedSessionUseCase],
      useFactory: (
        start: StartAuthenticatedSessionUseCase,
      ): SessionStarter => ({
        // the Google flow is browser-only (refresh cookie, web fingerprint for MFA)
        start: (input) => start.execute({ ...input, clientType: 'web' }),
      }),
    },
    provideClass(StartGoogleAuthorizationUseCase, [
      OIDC_PROVIDER,
      OIDC_STATES,
      OIDC_SECRETS,
      CLOCK,
    ]),
    provideClass(CompleteGoogleAuthorizationUseCase, [
      OIDC_PROVIDER,
      OIDC_STATES,
      OIDC_SECRETS,
      FEDERATED_IDENTITY_REPOSITORY,
      USER_ACCOUNTS,
      SESSION_STARTER,
      UNIT_OF_WORK,
      CLOCK,
      AUDIT_RECORDER,
    ]),
    provideClass(ListIdentitiesUseCase, [
      FEDERATED_IDENTITY_REPOSITORY,
      USER_ACCOUNTS,
    ]),
    provideClass(UnlinkIdentityUseCase, [
      FEDERATED_IDENTITY_REPOSITORY,
      USER_ACCOUNTS,
      UNIT_OF_WORK,
      CLOCK,
    ]),
  ],
  exports: [
    StartGoogleAuthorizationUseCase,
    CompleteGoogleAuthorizationUseCase,
    ListIdentitiesUseCase,
    UnlinkIdentityUseCase,
  ],
})
export class FederationCoreModule implements OnModuleInit {
  constructor(private readonly audited: AuditedEvents) {}

  /** Account linking is audited. */
  onModuleInit(): void {
    this.audited.register(
      'federation.identity.linked',
      'federation.identity.unlinked',
    );
  }
}
