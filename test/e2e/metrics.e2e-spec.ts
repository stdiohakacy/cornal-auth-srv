import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { CLOCK, type Clock } from '../../src/shared/application/ports.js';
import { MetricsRegistry } from '../../src/shared/infrastructure/metrics/metrics-registry.js';
import { createTestApp } from './support/create-app.js';

const PASSWORD = 'correct-horse-battery';
let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `100.92.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
/** Wall clock with a movable offset, to step past the 10 s refresh grace window. */
const clock: Clock & { offsetMs: number } = {
  offsetMs: 0,
  now() {
    return new Date(Date.now() + this.offsetMs);
  },
};

describe('metrics (e2e)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await createTestApp(
      { APP_ROLE: 'login' },
      { providers: [{ token: CLOCK, value: clock }] },
    );
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    clock.offsetMs = 0;
  });

  const http = () => request(app.getHttpServer());
  const scrape = () => app.get(MetricsRegistry).metrics();
  /** Value of one series in the exposition text (0 when absent). */
  const valueOf = async (series: string): Promise<number> => {
    const line = (await scrape())
      .split('\n')
      .find((l) => l.startsWith(`${series} `));
    return line ? Number(line.slice(series.length + 1)) : 0;
  };
  async function registered(): Promise<string> {
    const email = `metrics-${Date.now()}-${Math.random().toString(36).slice(2)}@test.local`;
    await http()
      .post('/auth/register')
      .set('x-forwarded-for', nextIp())
      .send({ email, password: PASSWORD })
      .expect(202);
    return email;
  }
  const login = (email: string, password = PASSWORD) =>
    http()
      .post('/auth/login')
      .set('x-forwarded-for', nextIp())
      .set('x-client-type', 'mobile')
      .send({ email, password });

  it('a login counts http_requests_total under its route template', async () => {
    const series =
      'http_requests_total{method="POST",route="/auth/login",status="200"}';
    const before = await valueOf(series);

    await login(await registered()).expect(200);

    expect(await valueOf(series)).toBe(before + 1);
  });

  it('unknown paths are counted as route="unmatched"', async () => {
    const series =
      'http_requests_total{method="GET",route="unmatched",status="404"}';
    const before = await valueOf(series);

    await http().get(`/nope/${Math.random()}`).expect(404);
    await http().get('/wp-admin.php').expect(404);

    expect(await valueOf(series)).toBe(before + 2);
    expect(await scrape()).not.toContain('wp-admin');
  });

  it('a wrong password increments auth_login_failures_total{reason="invalid_credentials"}', async () => {
    const series = 'auth_login_failures_total{reason="invalid_credentials"}';
    const before = await valueOf(series);

    await login(await registered(), 'wrong-password-123').expect(401);

    expect(await valueOf(series)).toBe(before + 1);
    expect(
      await valueOf(
        'auth_domain_errors_total{code="IDENTITY.INVALID_CREDENTIALS"}',
      ),
    ).toBeGreaterThan(0);
  });

  it('a refresh conflict and a reuse are counted', async () => {
    const conflict =
      'auth_domain_errors_total{code="SESSION.REFRESH_CONFLICT"}';
    const reuse =
      'auth_domain_events_total{type="session.refresh_reuse_detected"}';
    const [conflictsBefore, reusesBefore] = [
      await valueOf(conflict),
      await valueOf(reuse),
    ];
    const { refreshToken } = (await login(await registered()).expect(200)).body;
    const refresh = () =>
      http()
        .post('/auth/refresh')
        .set('x-client-type', 'mobile')
        .send({ refreshToken });

    await refresh().expect(200);
    await refresh().expect(409); // inside the grace window
    clock.offsetMs = 11_000;
    await refresh().expect(401); // outside it: reuse

    expect(await valueOf(conflict)).toBe(conflictsBefore + 1);
    expect(await valueOf(reuse)).toBe(reusesBefore + 1);
  });

  it('hash admission and revocation feed gauges are exported', async () => {
    const text = await scrape();

    expect(text).toMatch(/^auth_hash_admission_in_flight \d+$/m);
    expect(text).toMatch(/^auth_hash_admission_queued \d+$/m);
    expect(text).toMatch(/^auth_revocation_feed_stale_seconds [\d.]+$/m);
    expect(text).toContain('# TYPE auth_revocation_lag_seconds histogram');
  });

  it('default metrics include the event-loop delay', async () => {
    expect(await scrape()).toContain('nodejs_eventloop_lag_p99_seconds');
  });
});
