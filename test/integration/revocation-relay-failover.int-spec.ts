import { randomUUIDv7 } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TestingModule } from '@nestjs/testing';
import type { Redis } from 'ioredis';
import { DataSource } from 'typeorm';
import { REVOCATION_STREAM } from '../../src/modules/revocation/infrastructure/revocation-fanout.consumer.js';
import { RevocationCoreModule } from '../../src/modules/revocation/revocation-core.module.js';
import { RevocationWorkerModule } from '../../src/modules/revocation/revocation-worker.module.js';
import {
  REVOCATION_ISSUER,
  type RevocationIssuer,
  UNIT_OF_WORK,
  type UnitOfWork,
} from '../../src/shared/application/ports.js';
import { ok } from '../../src/shared/domain/result.js';
import { ClockModule } from '../../src/shared/infrastructure/clock.module.js';
import { RedisModule } from '../../src/shared/infrastructure/redis/redis.module.js';
import { createPersistenceApp } from './support/persistence-app.js';
import { createTestRedis } from './support/redis.js';

describe('revocation delivery when the issuing process dies (integration)', () => {
  let issuing: TestingModule | undefined;
  let survivor: TestingModule;
  let redis: Redis;

  beforeAll(async () => {
    redis = createTestRedis();
    await redis.connect();
    issuing = await createPersistenceApp({
      imports: [ClockModule, RevocationCoreModule],
    });
    await issuing.get(DataSource).query('DELETE FROM nest_outbox.messages');
    survivor = await createPersistenceApp({
      config: { OUTBOX_RELAY_ENABLED: true },
      imports: [ClockModule, RedisModule, RevocationWorkerModule],
    });
  });

  afterAll(async () => {
    await issuing?.close();
    await survivor.close();
    redis.disconnect();
  });

  it('another relay delivers within 1s when the issuing process dies after commit', async () => {
    const app = issuing;
    if (!app) throw new Error('issuing app missing');
    const subjectId = randomUUIDv7();

    await app.get<UnitOfWork>(UNIT_OF_WORK).run(async () => {
      await app.get<RevocationIssuer>(REVOCATION_ISSUER).issue({
        kind: 'user',
        subjectId,
        minVersion: 2,
        reason: 'password_change',
      });
      return ok(undefined);
    });
    await app.close(); // "crash": its own relay never ran
    issuing = undefined;
    const t0 = Date.now();

    for (;;) {
      const entries = await redis.xrevrange(
        REVOCATION_STREAM,
        '+',
        '-',
        'COUNT',
        50,
      );
      if (entries.some(([, fields]) => fields.includes(subjectId))) break;
      if (Date.now() - t0 > 1000) throw new Error('not delivered within 1s');
      await sleep(50);
    }
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
