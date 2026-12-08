import { type DynamicModule, Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { AppConfigModule } from './config/app-config.module.js';
import type { AppConfig, AppRole } from './config/env.schema.js';
import { AuditApiModule } from './modules/audit/audit-api.module.js';
import { AuditWorkerModule } from './modules/audit/audit-worker.module.js';
import { FederationApiModule } from './modules/federation/federation-api.module.js';
import { FederationHttpModule } from './modules/federation/federation-http.module.js';
import { HealthModule } from './health/health.module.js';
import { AccessControlCoreModule } from './modules/access-control/access-control-core.module.js';
import { AccessControlHttpModule } from './modules/access-control/access-control-http.module.js';
import { OrganizationApiModule } from './modules/organization/organization-api.module.js';
import { OrganizationWorkerModule } from './modules/organization/organization-worker.module.js';
import { RevocationApiModule } from './modules/revocation/revocation-api.module.js';
import { RevocationWorkerModule } from './modules/revocation/revocation-worker.module.js';
import { IdentityApiModule } from './modules/identity/identity-api.module.js';
import { IdentityHttpModule } from './modules/identity/identity-http.module.js';
import { IdentityWorkerModule } from './modules/identity/identity-worker.module.js';
import { MfaApiModule } from './modules/mfa/mfa-api.module.js';
import {
  SessionApiModule,
  SessionHttpModule,
} from './modules/session/session-http.module.js';
import { assertNever } from './shared/domain/guard.js';
import { SessionWorkerModule } from './modules/session/session-worker.module.js';
import { MetricsModule } from './shared/infrastructure/metrics/metrics.module.js';
import { OutboxMetricsModule } from './shared/infrastructure/metrics/outbox-metrics.module.js';
import { IdentityCoreModule } from './modules/identity/identity-core.module.js';
import { OrganizationCoreModule } from './modules/organization/organization-core.module.js';
import { SessionCoreModule } from './modules/session/session-core.module.js';
import { ClockModule } from './shared/infrastructure/clock.module.js';
import { AppMailModule } from './shared/infrastructure/mail/mail.module.js';
import { LoggingModule } from './shared/infrastructure/logging/logging.module.js';
import { PersistenceModule } from './shared/infrastructure/persistence/persistence.module.js';
import { RedisModule } from './shared/infrastructure/redis/redis.module.js';
import { RequestContextModule } from './shared/infrastructure/request-context/request-context.module.js';

/**
 * One image, three roles (`login` | `api` | `worker`). Each phase adds its modules to the
 * role(s) that serve them, so a bug in admin endpoints cannot take the login fleet down.
 */
/** Feature modules served by each role. */
function roleModules(role: AppRole) {
  switch (role) {
    case 'login':
      return [IdentityHttpModule, SessionHttpModule, FederationHttpModule];
    case 'api':
      return [
        SessionApiModule,
        IdentityApiModule,
        OrganizationApiModule,
        AccessControlHttpModule,
        RevocationApiModule,
        MfaApiModule,
        FederationApiModule,
        AuditApiModule,
      ];
    case 'worker':
      return [
        // scheduled jobs run only in the worker role
        ScheduleModule.forRoot(),
        IdentityWorkerModule,
        SessionWorkerModule,
        OrganizationWorkerModule,
        RevocationWorkerModule,
        AuditWorkerModule,
        OutboxMetricsModule,
      ];
    default:
      return assertNever(role);
  }
}

/** Shared infrastructure every process needs (config, logging, DB + outbox, Redis, clock...). */
const coreModules = (config: AppConfig) => [
  AppConfigModule.forRoot(config),
  RequestContextModule,
  MetricsModule,
  LoggingModule,
  HealthModule,
  PersistenceModule,
  AccessControlCoreModule,
  RedisModule,
  ClockModule,
  AppMailModule,
];

@Module({})
export class AppModule {
  /** One-shot ops commands (`src/ops/`): use cases only, no controllers, consumers or jobs. */
  static forOps(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ...coreModules(config),
        IdentityCoreModule,
        SessionCoreModule,
        OrganizationCoreModule,
      ],
    };
  }

  static forRole(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        AppConfigModule.forRoot(config),
        RequestContextModule,
        MetricsModule,
        LoggingModule,
        HealthModule,
        PersistenceModule,
        AccessControlCoreModule,
        RedisModule,
        ClockModule,
        AppMailModule,
        ...roleModules(config.APP_ROLE),
      ],
    };
  }
}
