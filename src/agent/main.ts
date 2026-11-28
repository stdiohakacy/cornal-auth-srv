import { parseAgentConfig } from './agent-config.js';
import { startAgent } from './agent.js';

async function main(): Promise<void> {
  // Opt-in only: auth-srv's .env holds signing keys the agent must never read implicitly.
  const envFile = process.env['AGENT_ENV_FILE'];
  if (envFile !== undefined) process.loadEnvFile(envFile);

  const config = parseAgentConfig(process.env);
  if (!config.ok) {
    process.stderr.write(
      `Invalid authz-agent configuration:\n${config.error}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const agent = await startAgent(config.value);
  const shutdown = (): void => {
    void agent.stop().then(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

await main();
