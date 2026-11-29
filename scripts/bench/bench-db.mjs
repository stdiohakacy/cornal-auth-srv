// Throwaway database for `pnpm bench:auth`: never the dev or test databases.
import { execFileSync } from 'node:child_process';
import { randomUUIDv7 } from 'node:crypto';
import pg from 'pg';

export const BENCH_DB = 'cornal_auth_bench';

/** Drops and recreates the bench database next to `directUrl`'s, migrated. Returns its URL. */
export async function createBenchDatabase(directUrl) {
  const admin = new pg.Client({ connectionString: directUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${BENCH_DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${BENCH_DB}`);
  } finally {
    await admin.end();
  }
  const url = new URL(directUrl);
  url.pathname = `/${BENCH_DB}`;
  execFileSync(process.execPath, ['dist/database/migrate.js'], {
    env: { ...process.env, DATABASE_URL: url.toString(), DATABASE_DIRECT_URL: url.toString() },
    stdio: 'inherit',
  });
  return url.toString();
}

/** `count` verified users sharing one Argon2 hash (each login still pays a full verify). */
export async function seedUsers(url, count, passwordHash) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const ids = Array.from({ length: count }, () => randomUUIDv7());
    const emails = ids.map((_, i) => `bench-${i}@bench.local`);
    await client.query(
      `INSERT INTO users (id, email, email_verified_at)
       SELECT * FROM unnest($1::uuid[], $2::citext[], array_fill(now(), ARRAY[$3::int]))`,
      [ids, emails, count],
    );
    await client.query(
      `INSERT INTO password_credentials (user_id, password_hash)
       SELECT id, $2 FROM unnest($1::uuid[]) AS id`,
      [ids, passwordHash],
    );
    return emails;
  } finally {
    await client.end();
  }
}
