import { randomUUIDv7 } from 'node:crypto';
import { SignJWT } from 'jose';
import {
  ACCESS_TOKEN_TYPE,
  verifyAccessToken,
} from '#src/sdk/verify-access-token.js';
import {
  fromEpochSeconds,
  toEpochSeconds,
} from '#src/shared/domain/duration.js';
import type { AccessClaims, AccessTokenService } from '../application/ports.js';
import type { KeyRing } from './key-ring.js';

export class JoseTokenService implements AccessTokenService {
  constructor(
    private readonly keys: KeyRing,
    private readonly issuer: string,
    private readonly audience: string,
    private readonly ttlSeconds: number,
  ) {}

  async issue(
    claims: AccessClaims,
  ): Promise<{ token: string; expiresIn: number }> {
    const token = await new SignJWT({
      sid: claims.sid,
      uv: claims.uv,
      amr: [...claims.amr],
      auth_time: toEpochSeconds(claims.authTime),
      ...(claims.org
        ? {
            org: claims.org.orgId,
            mid: claims.org.membershipId,
            mv: claims.org.mv,
            ov: claims.org.ov,
            pcv: claims.org.pcv,
            pbits: claims.org.pbits,
          }
        : {}),
    })
      .setProtectedHeader({
        alg: 'ES256',
        kid: this.keys.signer.kid,
        typ: ACCESS_TOKEN_TYPE,
      })
      .setSubject(claims.sub)
      .setIssuer(this.issuer)
      .setAudience(this.audience)
      .setJti(randomUUIDv7())
      .setIssuedAt()
      .setExpirationTime(`${this.ttlSeconds}s`)
      .sign(this.keys.signer.key);
    return { token, expiresIn: this.ttlSeconds };
  }

  async verify(token: string): Promise<AccessClaims | undefined> {
    const verified = await verifyAccessToken(
      token,
      this.keys.verificationKeys,
      {
        issuer: this.issuer,
        audience: this.audience,
      },
    );
    if (verified === undefined) return undefined;
    const { sub, sid, uv, amr, authTime, org } = verified;
    return {
      sub,
      sid,
      uv,
      amr,
      authTime: fromEpochSeconds(authTime),
      ...(org
        ? {
            org: {
              orgId: org.id,
              membershipId: org.mid,
              mv: org.mv,
              ov: org.ov,
              pcv: org.pcv,
              pbits: org.pbits,
            },
          }
        : {}),
    };
  }
}
