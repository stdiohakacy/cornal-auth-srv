import { randomUUIDv7 } from 'node:crypto';
import type { TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { FederatedIdentity } from '../../src/modules/federation/domain/federated-identity.js';
import { ExternalIdentityTakenError } from '../../src/modules/federation/domain/federation.errors.js';
import { TypeOrmFederatedIdentityRepository } from '../../src/modules/federation/infrastructure/typeorm-federated-identity.repository.js';
import {
  UNIT_OF_WORK,
  type UnitOfWork,
} from '../../src/shared/application/ports.js';
import { ok } from '../../src/shared/domain/result.js';
import { TransactionContext } from '../../src/shared/infrastructure/persistence/transaction-context.js';
import { createPersistenceApp } from './support/persistence-app.js';

const now = new Date('2026-11-29T10:00:00Z');

describe('FederatedIdentity repository (integration)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let uow: UnitOfWork;
  let identities: TypeOrmFederatedIdentityRepository;

  const inTx = (fn: () => Promise<void>): Promise<void> =>
    uow.run(async () => ok(await fn())).then(() => undefined);

  async function userId(): Promise<string> {
    const id = randomUUIDv7();
    await dataSource.query('INSERT INTO users (id, email) VALUES ($1, $2)', [
      id,
      `${id}@test.local`,
    ]);
    return id;
  }
  const link = (user: string, subject: string = randomUUIDv7()) =>
    FederatedIdentity.link({
      userId: user,
      provider: 'google',
      subject,
      email: 'g@b.co',
      emailVerified: true,
      auto: false,
      now,
    });

  beforeAll(async () => {
    moduleRef = await createPersistenceApp();
    dataSource = moduleRef.get(DataSource);
    uow = moduleRef.get<UnitOfWork>(UNIT_OF_WORK);
    identities = new TypeOrmFederatedIdentityRepository(
      dataSource,
      moduleRef.get(TransactionContext),
    );
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('round-trips, finds by subject and lists by user', async () => {
    const user = await userId();
    const identity = link(user, 'sub-rt');
    await inTx(() => identities.save(identity));

    const found = await identities.findBySubject('google', 'sub-rt');
    expect(found?.id).toBe(identity.id);
    expect(found?.snapshot).toEqual(identity.snapshot);
    expect((await identities.findById(identity.id))?.userId).toBe(user);
    expect((await identities.listByUser(user)).map((i) => i.id)).toEqual([
      identity.id,
    ]);
    expect(await identities.findBySubject('google', 'nope')).toBeUndefined();
  });

  it('updates the profile on recordSignIn', async () => {
    const identity = link(await userId());
    await inTx(() => identities.save(identity));
    const later = new Date('2026-11-29T12:00:00Z');

    identity.recordSignIn({
      email: 'new@b.co',
      emailVerified: false,
      now: later,
    });
    await inTx(() => identities.save(identity));

    expect((await identities.findById(identity.id))?.snapshot).toMatchObject({
      email: 'new@b.co',
      emailVerified: false,
      lastUsedAt: later,
    });
  });

  it('duplicate subject throws ExternalIdentityTakenError', async () => {
    const subject = randomUUIDv7();
    const owner = await userId();
    await inTx(() => identities.save(link(owner, subject)));
    const other = await userId();

    await expect(
      inTx(() => identities.save(link(other, subject))),
    ).rejects.toBeInstanceOf(ExternalIdentityTakenError);
  });

  it('remove deletes the row', async () => {
    const identity = link(await userId());
    await inTx(() => identities.save(identity));

    identity.unlink(now);
    await inTx(() => identities.remove(identity));

    expect(await identities.findById(identity.id)).toBeUndefined();
  });
});
