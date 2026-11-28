import { randomUUIDv7 } from 'node:crypto';
import type { TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { RevocationCoreModule } from '../../src/modules/revocation/revocation-core.module.js';
import {
  REVOCATION_ISSUER,
  type RevocationIssuer,
  UNIT_OF_WORK,
  type UnitOfWork,
} from '../../src/shared/application/ports.js';
import { InvariantViolation } from '../../src/shared/domain/domain-error.js';
import { err, ok } from '../../src/shared/domain/result.js';
import { ClockModule } from '../../src/shared/infrastructure/clock.module.js';
import { createPersistenceApp } from './support/persistence-app.js';

describe('TypeOrmRevocationIssuer (integration)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let uow: UnitOfWork;
  let issuer: RevocationIssuer;

  const revocationRows = (
    subjectId: string,
  ): Promise<{ min_version: number | null; lifetime_s: number }[]> =>
    dataSource.query(
      `SELECT min_version, extract(epoch FROM expires_at - created_at)::int AS lifetime_s
         FROM revocation_events WHERE subject_id = $1`,
      [subjectId],
    );
  const outboxKeys = async (key: string): Promise<string[]> =>
    (
      await dataSource.query(
        'SELECT topic FROM nest_outbox.messages WHERE key = $1',
        [key],
      )
    ).map((row: { topic: string }) => row.topic);

  beforeAll(async () => {
    moduleRef = await createPersistenceApp({
      imports: [ClockModule, RevocationCoreModule],
      config: { ACCESS_TOKEN_TTL_SECONDS: 600 },
    });
    dataSource = moduleRef.get(DataSource);
    uow = moduleRef.get<UnitOfWork>(UNIT_OF_WORK);
    issuer = moduleRef.get<RevocationIssuer>(REVOCATION_ISSUER);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('writes the row and the outbox message in one transaction', async () => {
    const subjectId = randomUUIDv7();

    await uow.run(async () => {
      await issuer.issue({
        kind: 'user',
        subjectId,
        minVersion: 3,
        reason: 'password_change',
      });
      return ok(undefined);
    });

    const rows = await revocationRows(subjectId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.min_version).toBe(3);
    expect(Math.abs((rows[0]?.lifetime_s ?? 0) - 660)).toBeLessThanOrEqual(5);
    expect(await outboxKeys(`user:${subjectId}`)).toEqual([
      'revocation.issued',
    ]);
  });

  it('leaves nothing behind when the use case returns err()', async () => {
    const subjectId = randomUUIDv7();

    await uow.run(async () => {
      await issuer.issue({
        kind: 'session',
        subjectId,
        minVersion: null,
        reason: 'logout',
      });
      return err('rejected');
    });

    expect(await revocationRows(subjectId)).toEqual([]);
    expect(await outboxKeys(`session:${subjectId}`)).toEqual([]);
  });

  it('refuses to write outside a unit of work', async () => {
    await expect(
      issuer.issue({
        kind: 'org',
        subjectId: randomUUIDv7(),
        minVersion: 1,
        reason: 'role_permissions_changed',
      }),
    ).rejects.toBeInstanceOf(InvariantViolation);
  });
});
