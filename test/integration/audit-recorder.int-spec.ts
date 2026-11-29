import type { TestingModule } from '@nestjs/testing';
import { Outbox } from '@nestjs/outbox';
import { DataSource, type EntityManager } from 'typeorm';
import {
  AUDIT_RECORDER,
  type AuditRecorder,
} from '../../src/shared/application/ports.js';
import { OutboxAuditRecorder } from '../../src/shared/infrastructure/audit/outbox-audit-recorder.js';
import { RequestContext } from '../../src/shared/infrastructure/request-context/request-context.js';
import { createPersistenceApp } from './support/persistence-app.js';

describe('OutboxAuditRecorder (integration)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;

  beforeAll(async () => {
    moduleRef = await createPersistenceApp();
    dataSource = moduleRef.get(DataSource);
  });

  beforeEach(async () => {
    await dataSource.query('DELETE FROM nest_outbox.messages');
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  it('writes one audit.session.login_failed message with no key and the request headers', async () => {
    const recorder = moduleRef.get<AuditRecorder>(AUDIT_RECORDER);

    await moduleRef.get(RequestContext).run(
      {
        requestId: 'req-rec-1',
        ip: '192.0.2.4',
        userAgent: 'ua',
        actorId: undefined,
      },
      () =>
        recorder.record({
          action: 'session.login_failed',
          outcome: 'failure',
          subjectUserId: 'u-1',
          metadata: { reason: 'invalid_credentials' },
        }),
    );

    const rows: {
      id: string;
      topic: string;
      key: string | null;
      headers: Record<string, string>;
      payload: Record<string, unknown>;
    }[] = await dataSource.query(
      'SELECT id, topic, key, headers, payload FROM nest_outbox.messages',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      topic: 'audit.session.login_failed',
      key: null,
      headers: {
        'x-request-id': 'req-rec-1',
        'x-ip': '192.0.2.4',
        'x-user-agent': 'ua',
      },
      payload: {
        type: 'session.login_failed',
        outcome: 'failure',
        payload: { reason: 'invalid_credentials', userId: 'u-1' },
      },
    });
    expect(rows[0]?.payload['id']).toBe(rows[0]?.id);
  });

  it('a storage failure is swallowed', async () => {
    const broken = {
      add: () => Promise.reject(new Error('db down')),
      notify: () => undefined,
    } as unknown as Outbox<EntityManager>; // test double: only add/notify are used
    const recorder = new OutboxAuditRecorder(
      dataSource,
      broken,
      moduleRef.get(RequestContext),
      { now: () => new Date() },
    );

    await expect(
      recorder.record({ action: 'session.login_failed', outcome: 'failure' }),
    ).resolves.toBeUndefined();
  });
});
