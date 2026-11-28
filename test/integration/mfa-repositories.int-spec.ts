import { randomBytes, randomUUIDv7 } from 'node:crypto';
import type { TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { MfaFactor } from '../../src/modules/mfa/domain/mfa-factor.js';
import { TypeOrmMfaFactorRepository } from '../../src/modules/mfa/infrastructure/typeorm-mfa-factor.repository.js';
import { TypeOrmRecoveryCodeRepository } from '../../src/modules/mfa/infrastructure/typeorm-recovery-code.repository.js';
import {
  UNIT_OF_WORK,
  type UnitOfWork,
} from '../../src/shared/application/ports.js';
import { ok } from '../../src/shared/domain/result.js';
import { TransactionContext } from '../../src/shared/infrastructure/persistence/transaction-context.js';
import { createPersistenceApp } from './support/persistence-app.js';

const now = new Date('2026-11-28T10:00:00Z');

describe('MFA repositories (integration)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let uow: UnitOfWork;
  let factors: TypeOrmMfaFactorRepository;
  let codes: TypeOrmRecoveryCodeRepository;

  const inTx = <T>(fn: () => Promise<T>): Promise<T> =>
    uow
      .run(async () => ok(await fn()))
      .then((result) => {
        if (!result.ok) throw new Error('unexpected err');
        return result.value;
      });

  async function userId(): Promise<string> {
    const id = randomUUIDv7();
    await dataSource.query('INSERT INTO users (id, email) VALUES ($1, $2)', [
      id,
      `${id}@test.local`,
    ]);
    return id;
  }
  const enroll = (user: string) =>
    MfaFactor.enroll({
      userId: user,
      keyId: 'k1',
      ciphertext: randomBytes(48),
      now,
    });
  async function confirmed(user: string): Promise<MfaFactor> {
    const factor = enroll(user);
    factor.confirm(now);
    await inTx(() => factors.save(factor));
    return factor;
  }

  beforeAll(async () => {
    moduleRef = await createPersistenceApp();
    dataSource = moduleRef.get(DataSource);
    uow = moduleRef.get<UnitOfWork>(UNIT_OF_WORK);
    const tx = moduleRef.get(TransactionContext);
    factors = new TypeOrmMfaFactorRepository(dataSource, tx);
    codes = new TypeOrmRecoveryCodeRepository(dataSource, tx);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('round-trips a pending factor, then confirms it', async () => {
    const user = await userId();
    const factor = enroll(user);
    await inTx(() => factors.save(factor));

    const pending = await factors.pendingOf(user);
    expect(pending?.id).toBe(factor.id);
    expect(pending?.sealed.keyId).toBe('k1');
    expect(Buffer.from(pending?.sealed.ciphertext ?? [])).toEqual(
      Buffer.from(factor.sealed.ciphertext),
    );
    expect(await factors.confirmedOf(user)).toBeUndefined();

    pending?.confirm(now);
    await inTx(async () => {
      if (pending) await factors.save(pending);
    });
    expect((await factors.confirmedOf(user))?.id).toBe(factor.id);
    expect(await factors.pendingOf(user)).toBeUndefined();
  });

  it('consumes a step once', async () => {
    const factor = await confirmed(await userId());

    expect(await inTx(() => factors.consumeStep(factor.id, 1000))).toBe(true);
    expect(await inTx(() => factors.consumeStep(factor.id, 1000))).toBe(false);
  });

  it('refuses an older step after a newer one', async () => {
    const factor = await confirmed(await userId());

    expect(await inTx(() => factors.consumeStep(factor.id, 1001))).toBe(true);
    expect(await inTx(() => factors.consumeStep(factor.id, 1000))).toBe(false);
    expect(await inTx(() => factors.consumeStep(factor.id, 1002))).toBe(true);
  });

  it('allows one confirmed factor per user', async () => {
    const user = await userId();
    await confirmed(user);

    await expect(confirmed(user)).rejects.toThrow();
  });

  it('deletePendingOf removes only unconfirmed factors', async () => {
    const user = await userId();
    const kept = await confirmed(user);
    await inTx(() => factors.save(enroll(user)));

    await inTx(() => factors.deletePendingOf(user));

    expect(await factors.pendingOf(user)).toBeUndefined();
    expect((await factors.confirmedOf(user))?.id).toBe(kept.id);
  });

  it('consumes a recovery code once', async () => {
    const user = await userId();
    const hash = randomBytes(32);
    await inTx(() => codes.replaceAll(user, [hash, randomBytes(32)]));

    expect(await inTx(() => codes.consume(user, hash))).toBe(true);
    expect(await inTx(() => codes.consume(user, hash))).toBe(false);
    expect(await codes.remaining(user)).toBe(1);
  });

  it('replaceAll drops previous codes', async () => {
    const user = await userId();
    const old = randomBytes(32);
    await inTx(() => codes.replaceAll(user, [old]));

    await inTx(() =>
      codes.replaceAll(
        user,
        Array.from({ length: 10 }, () => randomBytes(32)),
      ),
    );

    expect(await codes.remaining(user)).toBe(10);
    expect(await inTx(() => codes.consume(user, old))).toBe(false);
  });
});
