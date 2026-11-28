import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CLOCK } from '#src/shared/application/ports.js';
import { provideClass } from '#src/shared/infrastructure/di/provide-class.js';
import { GetRevocationSnapshotUseCase } from './application/get-revocation-snapshot.use-case.js';
import { REVOCATION_SNAPSHOT_READER } from './application/ports.js';
import { TypeOrmRevocationSnapshotReader } from './infrastructure/typeorm-revocation-snapshot.reader.js';
import { InternalRevocationsController } from './presentation/internal-revocations.controller.js';
import { InternalTokenGuard } from './presentation/internal-token.guard.js';

/** `api` role: GET /internal/revocations for authz-agents. */
@Module({
  controllers: [InternalRevocationsController],
  providers: [
    InternalTokenGuard,
    provideClass(
      TypeOrmRevocationSnapshotReader,
      [DataSource],
      REVOCATION_SNAPSHOT_READER,
    ),
    provideClass(GetRevocationSnapshotUseCase, [
      REVOCATION_SNAPSHOT_READER,
      CLOCK,
    ]),
  ],
})
export class RevocationApiModule {}
