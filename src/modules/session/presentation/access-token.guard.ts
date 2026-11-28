import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { RevocationMap } from '#src/sdk/revocation-map.js';
import { CLOCK, type Clock } from '#src/shared/application/ports.js';
import { RequestContext } from '#src/shared/infrastructure/request-context/request-context.js';
import {
  ACCESS_TOKEN_SERVICE,
  type AccessClaims,
  type AccessTokenService,
} from '../application/ports.js';
import { SessionInvalidError } from '../domain/session.errors.js';
import { revocationClaimsOf } from './revocation-claims.js';

export type AuthenticatedRequest = Request & { auth: AccessClaims };

const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;

/**
 * Verifies `Authorization: Bearer <access token>` locally (ES256, iss, aud, exp, typ) and exposes the
 * claims as `request.auth`, unless RevocationMap says the token is stale (revoked session, or a
 * user/membership/org version bumped since it was minted): then 401 `token_stale`, and the client
 * refreshes.
 */
@Injectable()
export class AccessTokenGuard implements CanActivate {
  constructor(
    @Inject(ACCESS_TOKEN_SERVICE) private readonly tokens: AccessTokenService,
    private readonly ctx: RequestContext,
    private readonly revocations: RevocationMap,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request & { auth?: AccessClaims }>();
    const match = BEARER.exec(req.header('authorization') ?? '');
    const claims = match?.[1] ? await this.tokens.verify(match[1]) : undefined;
    if (!claims) {
      http
        .getResponse<Response>()
        .setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
      throw new SessionInvalidError();
    }
    const verdict = this.revocations.check(
      revocationClaimsOf(claims),
      this.clock.now().getTime(),
    );
    if (!verdict.ok) {
      http
        .getResponse<Response>()
        .setHeader(
          'WWW-Authenticate',
          'Bearer error="invalid_token", error_description="token_stale"',
        );
      throw new SessionInvalidError();
    }
    req.auth = claims;
    const meta = this.ctx.current();
    if (meta) meta.actorId = claims.sub;
    return true;
  }
}
