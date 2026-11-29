/** NATS server for tests (docker compose `nats`, JetStream on). Tests use their own stream names. */
export const testNatsUrl = (): string =>
  process.env['TEST_NATS_URL'] ?? 'nats://localhost:4222';
