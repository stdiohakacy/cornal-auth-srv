import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { AppConfig } from '#src/config/env.schema.js';
import { InvariantViolation } from '#src/shared/domain/domain-error.js';

/**
 * Fixed, publicly known keys for development and tests only, so dev MFA factors survive restarts.
 * Production refuses them (env schema and here).
 */
export function devKeyFor(
  purpose: string,
  nodeEnv: AppConfig['NODE_ENV'],
  setting: string,
): Buffer {
  if (nodeEnv === 'production')
    throw new InvariantViolation(`${setting} is required in production`);
  new Logger('MfaKeys').warn(
    `No ${setting}: using the public development key; never use it with real users`,
  );
  return createHash('sha256').update(`cornal-dev-insecure:${purpose}`).digest();
}
