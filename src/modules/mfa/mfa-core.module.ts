import { AuditedEvents } from '#src/shared/infrastructure/persistence/audited-events.js';
import { Module, type OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { APP_CONFIG, type AppConfig } from '#src/config/env.schema.js';
import { CLOCK, UNIT_OF_WORK } from '#src/shared/application/ports.js';
import {
  from,
  provideClass,
} from '#src/shared/infrastructure/di/provide-class.js';
import { TransactionContext } from '#src/shared/infrastructure/persistence/transaction-context.js';
import { GetUserEmailsUseCase } from '../identity/application/get-user-emails.use-case.js';
import { RevokeUserTokensUseCase } from '../identity/application/revoke-user-tokens.use-case.js';
import { IdentityCoreModule } from '../identity/identity-core.module.js';
import { ConfirmTotpEnrollmentUseCase } from './application/confirm-totp-enrollment.use-case.js';
import { DisableTotpUseCase } from './application/disable-totp.use-case.js';
import { GetMfaStatusUseCase } from './application/get-mfa-status.use-case.js';
import { HasMfaUseCase } from './application/has-mfa.use-case.js';
import {
  MFA_ACCOUNT_LABEL,
  MFA_FACTOR_REPOSITORY,
  MFA_SECRETS,
  type MfaAccountLabel,
  RECOVERY_CODE_REPOSITORY,
  RECOVERY_CODES,
  USER_TOKEN_REVOKER,
  type UserTokenRevoker,
} from './application/ports.js';
import { StartTotpEnrollmentUseCase } from './application/start-totp-enrollment.use-case.js';
import { VerifyMfaCodeUseCase } from './application/verify-mfa-code.use-case.js';
import { RecoveryCodeHasher } from './infrastructure/recovery-codes.js';
import { SecretBox } from './infrastructure/secret-box.js';
import { TypeOrmMfaFactorRepository } from './infrastructure/typeorm-mfa-factor.repository.js';
import { TypeOrmRecoveryCodeRepository } from './infrastructure/typeorm-recovery-code.repository.js';

const VERIFY_DEPS = [
  MFA_FACTOR_REPOSITORY,
  RECOVERY_CODE_REPOSITORY,
  MFA_SECRETS,
  RECOVERY_CODES,
  UNIT_OF_WORK,
  CLOCK,
] as const;

/** TOTP factors and recovery codes. `VerifyMfaCodeUseCase` is the façade for other modules. */
@Module({
  imports: [IdentityCoreModule],
  providers: [
    provideClass(
      TypeOrmMfaFactorRepository,
      [DataSource, TransactionContext],
      MFA_FACTOR_REPOSITORY,
    ),
    provideClass(
      TypeOrmRecoveryCodeRepository,
      [DataSource, TransactionContext],
      RECOVERY_CODE_REPOSITORY,
    ),
    {
      provide: MFA_SECRETS,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        SecretBox.fromConfig(config.MFA_ENCRYPTION_KEYS, config.NODE_ENV),
    },
    {
      provide: RECOVERY_CODES,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) =>
        RecoveryCodeHasher.fromConfig(
          config.MFA_RECOVERY_CODE_KEY,
          config.NODE_ENV,
        ),
    },
    {
      provide: MFA_ACCOUNT_LABEL,
      inject: [GetUserEmailsUseCase],
      useFactory: (emails: GetUserEmailsUseCase): MfaAccountLabel => ({
        emailOf: async (userId) =>
          (await emails.execute({ userIds: [userId] })).get(userId),
      }),
    },
    provideClass(StartTotpEnrollmentUseCase, [
      MFA_FACTOR_REPOSITORY,
      MFA_SECRETS,
      MFA_ACCOUNT_LABEL,
      UNIT_OF_WORK,
      CLOCK,
      from<AppConfig>(APP_CONFIG, (c) => c.MFA_ISSUER),
    ]),
    provideClass(ConfirmTotpEnrollmentUseCase, [...VERIFY_DEPS]),
    provideClass(VerifyMfaCodeUseCase, [...VERIFY_DEPS]),
    provideClass(HasMfaUseCase, [MFA_FACTOR_REPOSITORY]),
    {
      provide: USER_TOKEN_REVOKER,
      inject: [RevokeUserTokensUseCase],
      useFactory: (useCase: RevokeUserTokensUseCase): UserTokenRevoker => ({
        revoke: (userId, reason) => useCase.execute({ userId, reason }),
      }),
    },
    provideClass(DisableTotpUseCase, [
      MFA_FACTOR_REPOSITORY,
      RECOVERY_CODE_REPOSITORY,
      VerifyMfaCodeUseCase,
      USER_TOKEN_REVOKER,
      UNIT_OF_WORK,
      CLOCK,
    ]),
    provideClass(GetMfaStatusUseCase, [
      MFA_FACTOR_REPOSITORY,
      RECOVERY_CODE_REPOSITORY,
    ]),
  ],
  exports: [
    StartTotpEnrollmentUseCase,
    ConfirmTotpEnrollmentUseCase,
    GetMfaStatusUseCase,
    VerifyMfaCodeUseCase,
    HasMfaUseCase,
    DisableTotpUseCase,
  ],
})
export class MfaCoreModule implements OnModuleInit {
  constructor(private readonly audited: AuditedEvents) {}

  /** MFA on/off is audited. */
  onModuleInit(): void {
    this.audited.register('mfa.totp.enrolled', 'mfa.totp.disabled');
  }
}
