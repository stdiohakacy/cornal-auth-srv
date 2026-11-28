// Load test for the authz-agent (roadmap Phase 7 "Done when"): `pnpm build && pnpm bench:agent`.
// Starts auth-srv (api role, port 3901) with a throwaway signing key, mints an org-scoped token
// with that key, boots the gateway + bench containers, then runs k6 against the agent and Envoy.
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseConfig } from '../../dist/config/env.schema.js';
import { JoseTokenService } from '../../dist/modules/session/infrastructure/jose-token-service.js';
import { KeyRing } from '../../dist/modules/session/infrastructure/key-ring.js';

const INTERNAL_TOKEN = 'gateway-internal-token-000000000000000';
const AUTH_PORT = '3901';

async function waitFor(url, label) {
  for (let i = 0; i < 150; i += 1) {
    const ok = await fetch(url)
      .then((r) => r.ok)
      .catch(() => false);
    if (ok) return;
    await sleep(200);
  }
  throw new Error(`${label} not ready: ${url}`);
}

const compose = (...args) =>
  execFileSync(
    'docker',
    ['compose', '--profile', 'gateway', '--profile', 'bench', ...args],
    {
      stdio: 'inherit',
    },
  );

const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  .privateKey.export({ format: 'pem', type: 'pkcs8' })
  .toString();
const signingKeys = JSON.stringify([{ kid: `bench-${Date.now()}`, pem }]);

// Same local settings as `pnpm start` (DB, Redis); the overrides below win.
if (existsSync('.env')) process.loadEnvFile('.env');
const env = {
  ...process.env,
  APP_ROLE: 'api',
  PORT: AUTH_PORT,
  LOG_LEVEL: 'warn',
  JWT_SIGNING_KEYS: signingKeys,
  INTERNAL_API_TOKEN: INTERNAL_TOKEN,
  // serves JWKS + the revocation snapshot only; must not touch the dev outbox
  OUTBOX_RELAY_ENABLED: 'false',
};
const parsed = parseConfig(env);
if (!parsed.ok) throw new Error(parsed.error);
const config = parsed.value;

const app = spawn(process.execPath, ['dist/main.js'], {
  env,
  stdio: 'inherit',
});
let status = 0;
try {
  await waitFor(
    `http://localhost:${AUTH_PORT}/.well-known/jwks.json`,
    'auth-srv',
  );

  const keys = await KeyRing.fromConfig(
    JSON.parse(signingKeys),
    config.NODE_ENV,
  );
  const { token } = await new JoseTokenService(
    keys,
    config.JWT_ISSUER,
    config.JWT_AUDIENCE,
    config.ACCESS_TOKEN_TTL_SECONDS,
  ).issue({
    sub: '01900000-0000-7000-8000-000000000001',
    sid: '01900000-0000-7000-8000-000000000002',
    uv: 0,
    amr: ['pwd'],
    authTime: new Date(),
    org: {
      orgId: '01900000-0000-7000-8000-000000000003',
      membershipId: '01900000-0000-7000-8000-000000000004',
      mv: 1,
      ov: 1,
      pcv: 1,
      pbits: 'AQ',
    },
  });

  // k6 is a one-shot `run` service, not part of `up`
  compose(
    'up',
    '-d',
    '--build',
    '--wait',
    'redis-gw',
    'authz-agent',
    'echo',
    'envoy',
    'authz-agent-tcp',
  );
  // fresh agents: the throwaway kid is unknown to any agent started before this run
  compose('restart', 'authz-agent', 'authz-agent-tcp');
  await waitFor('http://localhost:9902/readyz', 'bench agent');
  await waitFor('http://localhost:9901/readyz', 'gateway agent');

  for (const script of ['agent.js', 'envoy.js']) {
    process.stdout.write(`\n===== k6 ${script} =====\n`);
    try {
      compose(
        'run',
        '--rm',
        '-e',
        `TOKEN=${token}`,
        'k6',
        'run',
        `/bench/${script}`,
      );
    } catch {
      if (script === 'agent.js') status = 1; // the agent threshold is the gate
      process.stdout.write(`k6 ${script}: thresholds not met\n`);
    }
  }
} finally {
  app.kill('SIGTERM');
}
process.exitCode = status;
