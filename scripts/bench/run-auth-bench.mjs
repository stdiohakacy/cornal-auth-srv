// Load test for login and refresh (roadmap Phase 11): `pnpm build && pnpm bench:auth`.
// Fresh bench database + seeded users, a real `login`-role auth-srv, then k6 in the bench
// container. Results land in bench/results/ (git-ignored). `--dry-run`: everything but k6.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { Argon2PasswordHasher } from '../../dist/modules/identity/infrastructure/argon2-password-hasher.js';
import { createBenchDatabase, seedUsers } from './bench-db.mjs';

const PORT = 3902;
const METRICS_PORT = 9465;
const PASSWORD = 'bench-password-correct-horse';
const BENCH_USERS = 4000;
const REFRESH_SESSIONS = 400;
const dryRun = process.argv.includes('--dry-run');
const base = `http://localhost:${PORT}`;

async function waitFor(url, label) {
  for (let i = 0; i < 150; i += 1) {
    if (await fetch(url).then((r) => r.ok, () => false)) return;
    await sleep(200);
  }
  throw new Error(`${label} not ready: ${url}`);
}
const login = (email, i) =>
  fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-client-type': 'mobile',
      'x-forwarded-for': `10.250.${Math.floor(i / 250) % 250}.${(i % 250) + 1}`,
    },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
const scrape = async () =>
  (await fetch(`http://localhost:${METRICS_PORT}/metrics`)).text();
const series = (text, name) =>
  Number(
    text
      .split('\n')
      .find((l) => l.startsWith(`${name} `))
      ?.split(' ')[1] ?? Number.NaN,
  );

if (existsSync('.env')) process.loadEnvFile('.env');
const directUrl = process.env.DATABASE_DIRECT_URL;
if (!directUrl) throw new Error('DATABASE_DIRECT_URL is required (.env)');

// throttle counters from an earlier run (same dev Redis) would turn this run into 429s
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
let cleared = 0;
for await (const keys of redis.scanStream({ match: 'thr:*', count: 1000 })) {
  if (keys.length > 0) cleared += await redis.del(...keys);
}
redis.disconnect();
process.stdout.write(`cleared ${cleared} throttle keys\n`);

const url = await createBenchDatabase(directUrl);
const hash = await new Argon2PasswordHasher().hash(PASSWORD);
const emails = await seedUsers(url, BENCH_USERS, hash);
writeFileSync('bench/results/users.json', JSON.stringify(emails));

const app = spawn(process.execPath, ['dist/main.js'], {
  env: {
    ...process.env,
    APP_ROLE: 'login',
    PORT: String(PORT),
    METRICS_PORT: String(METRICS_PORT),
    // straight to PostgreSQL: PgBouncer serves the dev database name only
    DATABASE_URL: url,
    DATABASE_DIRECT_URL: url,
    TRUST_PROXY: 'true', // bench only: k6 sends synthetic client IPs
    PASSWORD_BREACH_CHECK: 'false',
    OUTBOX_RELAY_ENABLED: 'false',
    UV_THREADPOOL_SIZE: String(availableParallelism()),
    LOG_LEVEL: 'warn',
  },
  stdio: 'inherit',
});
let status = 0;
try {
  await waitFor(`${base}/health/ready`, 'auth-srv');
  const probe = await login(emails[0], 0);
  process.stdout.write(
    `ready: ${emails.length} users, 1 login ${probe.status}\n`,
  );
  if (probe.status !== 200) throw new Error('probe login failed');
  if (!dryRun) await runScenarios();
} catch (error) {
  status = 1;
  process.stderr.write(`${error instanceof Error ? error.stack : error}\n`);
} finally {
  app.kill('SIGTERM');
}
process.exitCode = status;

async function runScenarios() {
  // refresh chains: one per VU, minted by real logins (paced: not part of the measurement)
  const tokens = [];
  for (let i = 0; i < REFRESH_SESSIONS; i += 1) {
    const res = await login(emails[BENCH_USERS - 1 - i], 100_000 + i);
    if (res.status !== 200) throw new Error(`mint login ${res.status}`);
    tokens.push((await res.json()).refreshToken);
    if (i % 50 === 49) await sleep(1000);
  }
  writeFileSync('bench/results/refresh-tokens.json', JSON.stringify(tokens));

  const report = [];
  for (const name of ['login', 'refresh']) {
    process.stdout.write(`\n===== k6 ${name}.js =====\n`);
    const before = await scrape();
    try {
      execFileSync(
        'docker',
        [
          'compose',
          // the bench profile's services depend on gateway ones: both make a valid project
          '--profile',
          'gateway',
          '--profile',
          'bench',
          'run',
          '--no-deps',
          '--rm',
          '-e',
          `BASE_URL=http://host.docker.internal:${PORT}`,
          'k6',
          'run',
          '--summary-export',
          `/results/${name}.json`,
          `/bench/${name}.js`,
        ],
        { stdio: 'inherit' },
      );
    } catch {
      process.stdout.write(`k6 ${name}.js: thresholds not met\n`);
    }
    const after = await scrape();
    writeFileSync(`bench/results/${name}.metrics.txt`, after);
    report.push({
      name,
      eventLoopP99Ms: series(after, 'nodejs_eventloop_lag_p99_seconds') * 1000,
      http503:
        (series(after, `http_requests_total{method="POST",route="/auth/${name}",status="503"}`) || 0) -
        (series(before, `http_requests_total{method="POST",route="/auth/${name}",status="503"}`) || 0),
      http200:
        (series(after, `http_requests_total{method="POST",route="/auth/${name}",status="200"}`) || 0) -
        (series(before, `http_requests_total{method="POST",route="/auth/${name}",status="200"}`) || 0),
    });
  }
  writeFileSync('bench/results/auth-bench.json', JSON.stringify(report, null, 2));
  process.stdout.write(`\n${JSON.stringify(report, null, 2)}\n`);
}
