import { createHash, timingSafeEqual } from 'node:crypto';
import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';
import { APP_CONFIG, type AppConfig } from '#src/config/env.schema.js';

export const INTERNAL_TOKEN_HEADER = 'x-internal-token';

const digest = (value: string): Buffer =>
  createHash('sha256').update(value).digest();

/**
 * /internal/* only: the caller presents INTERNAL_API_TOKEN. Compared as sha256 digests so the
 * comparison is constant-time whatever the lengths. No token configured ⇒ always 403.
 */
@Injectable()
export class InternalTokenGuard implements CanActivate {
  readonly #expected: Buffer | undefined;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.#expected =
      config.INTERNAL_API_TOKEN === undefined
        ? undefined
        : digest(config.INTERNAL_API_TOKEN);
  }

  canActivate(context: ExecutionContext): boolean {
    const presented = context
      .switchToHttp()
      .getRequest<Request>()
      .header(INTERNAL_TOKEN_HEADER);
    if (
      this.#expected === undefined ||
      presented === undefined ||
      !timingSafeEqual(digest(presented), this.#expected)
    ) {
      throw new ForbiddenException();
    }
    return true;
  }
}
