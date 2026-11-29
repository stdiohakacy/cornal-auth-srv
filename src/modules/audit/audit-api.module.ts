import { Module } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { READ_DATA_SOURCE } from '#src/shared/infrastructure/persistence/read-data-source.js';
import { provideClass } from '#src/shared/infrastructure/di/provide-class.js';
import { ThrottlingModule } from '#src/shared/infrastructure/throttling/throttling.module.js';
import { SessionGuardModule } from '../session/session-guard.module.js';
import { ListOrgAuditUseCase } from './application/list-org-audit.use-case.js';
import { AUDIT_LOG_READER } from './application/ports.js';
import { PgAuditLogReader } from './infrastructure/pg-audit-log-reader.js';
import { OrgAuditController } from './presentation/org-audit.controller.js';

/** `api` role: reading an org's audit log (from the read replica when configured). */
@Module({
  imports: [SessionGuardModule, ThrottlingModule],
  providers: [
    {
      provide: AUDIT_LOG_READER,
      inject: [READ_DATA_SOURCE],
      useFactory: (dataSource: DataSource) => new PgAuditLogReader(dataSource),
    },
    provideClass(ListOrgAuditUseCase, [AUDIT_LOG_READER]),
  ],
  controllers: [OrgAuditController],
})
export class AuditApiModule {}
