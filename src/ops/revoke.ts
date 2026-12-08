// `pnpm ops:revoke -- --user <uuid> | --org <uuid> | --all-sessions [--dry-run]`
// Runbook: docs/ops/runbooks/mass-revocation.md. Needs the production env (DB, Redis) only.
import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module.js';
import { parseConfig } from '../config/env.schema.js';
import { parseRevokeArgs } from './revoke-args.js';
import { runRevocation } from './run-revocation.js';

async function main(): Promise<void> {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const args = parseRevokeArgs(process.argv.slice(2).filter((a) => a !== '--'));
  if (!args.ok) {
    process.stderr.write(`${args.error}\n`);
    process.exitCode = 2;
    return;
  }
  const config = parseConfig({
    ...process.env,
    // the fleet's workers relay the outbox; this one-shot process never does
    OUTBOX_RELAY_ENABLED: 'false',
    METRICS_PORT: '0',
  });
  if (!config.ok) {
    process.stderr.write(
      `Invalid environment configuration:\n${config.error}\n`,
    );
    process.exitCode = 1;
    return;
  }
  const app = await NestFactory.createApplicationContext(
    AppModule.forOps(config.value),
    { logger: ['error', 'warn'] },
  );
  try {
    const report = await runRevocation(app, args.value);
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } finally {
    await app.close();
  }
}

await main();
