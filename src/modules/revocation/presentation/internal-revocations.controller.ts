import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import {
  type RevocationSnapshotResponse,
  RevocationSnapshotResponseSchema,
} from '#src/contracts/revocation.schemas.js';
import { ApiResult } from '#src/shared/infrastructure/http/openapi/api-docs.js';
import { GetRevocationSnapshotUseCase } from '../application/get-revocation-snapshot.use-case.js';
import { InternalTokenGuard } from './internal-token.guard.js';

/** `api` role, internal network only: the live revocation set for authz-agents. */
@Controller('internal/revocations')
@UseGuards(InternalTokenGuard)
export class InternalRevocationsController {
  constructor(private readonly snapshot: GetRevocationSnapshotUseCase) {}

  @Get()
  @ApiResult(RevocationSnapshotResponseSchema)
  async get(
    // only full snapshots today; `since=<cursor>` can be added without breaking callers
    @Query('snapshot', { schema: z.literal('1') }) _snapshot: '1',
  ): Promise<RevocationSnapshotResponse> {
    return this.snapshot.execute();
  }
}
