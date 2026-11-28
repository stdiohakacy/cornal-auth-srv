import { randomUUIDv7 } from 'node:crypto';
import type { TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { RevocationCleanupJob } from '../../src/modules/revocation/infrastructure/revocation-cleanup.job.js';
import { createPersistenceApp } from './support/persistence-app.js';

describe('RevocationCleanupJob (integration)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let job: RevocationCleanupJob;

  const insert = (subjectId: string, expiresIn: string) =>
    dataSource.query(
      `INSERT INTO revocation_events (kind, subject_id, min_version, reason, expires_at)
       VALUES ('user', $1, 1, 'test', now() + $2::interval)`,
      [subjectId, expiresIn],
    );
  const remaining = async (ids: string[]): Promise<string[]> =>
    (
      await dataSource.query(
        'SELECT subject_id FROM revocation_events WHERE subject_id = ANY($1)',
        [ids],
      )
    ).map((row: { subject_id: string }) => row.subject_id);

  beforeAll(async () => {
    moduleRef = await createPersistenceApp();
    dataSource = moduleRef.get(DataSource);
    job = new RevocationCleanupJob(dataSource);
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('deletes expired rows only', async () => {
    const [old1, old2, live] = [randomUUIDv7(), randomUUIDv7(), randomUUIDv7()];
    await insert(old1, '-1 minute');
    await insert(old2, '-1 second');
    await insert(live, '10 minutes');

    expect(await job.run()).toBeGreaterThanOrEqual(2);
    expect(await remaining([old1, old2, live])).toEqual([live]);
  });

  it('is safe to run twice at once', async () => {
    const ids = [randomUUIDv7(), randomUUIDv7(), randomUUIDv7()];
    for (const id of ids) await insert(id, '-1 minute');

    await Promise.all([job.run(), job.run()]);

    expect(await remaining(ids)).toEqual([]);
  });
});
