import { z } from 'zod';
import { days, inSeconds } from '../shared/domain/duration.js';
import { err, ok, type Result } from '../shared/domain/result.js';

/** `[{ "kid": "...", "pem": "-----BEGIN PRIVATE KEY-----..." }]`: index 0 signs, all are published. */
const SigningKeysSchema = z
  .string()
  .transform((raw, ctx): unknown => {
    try {
      return JSON.parse(raw);
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'JWT_SIGNING_KEYS must be JSON',
      });
      return z.NEVER;
    }
  })
  .pipe(
    z
      .array(
        z.strictObject({
          kid: z.string().min(1).max(64),
          pem: z.string().startsWith('-----BEGIN PRIVATE KEY-----'),
        }),
      )
      .min(1),
  );

/** `[{ "kid": "k1", "key": "<base64 of 32 bytes>" }]`: index 0 encrypts, every kid decrypts. */
const MfaKeysSchema = z
  .string()
  .transform((raw, ctx): unknown => {
    try {
      return JSON.parse(raw);
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'MFA_ENCRYPTION_KEYS must be JSON',
      });
      return z.NEVER;
    }
  })
  .pipe(
    z
      .array(
        z.strictObject({
          kid: z.string().min(1).max(64),
          key: z
            .string()
            .refine(
              (key) => Buffer.from(key, 'base64').length === 32,
              'key must be base64 of exactly 32 bytes (AES-256)',
            ),
        }),
      )
      .min(1)
      .refine(
        (keys) => new Set(keys.map((k) => k.kid)).size === keys.length,
        'kids must be unique',
      ),
  );

/** Express `trust proxy` syntax: true | false | hop count | comma-separated names/CIDRs. */
const trustProxy = z
  .string()
  .default('loopback')
  .transform((raw): boolean | number | string => {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (/^\d+$/.test(raw)) return Number(raw);
    return raw;
  });

export const EnvSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    APP_ROLE: z.enum(['login', 'api', 'worker']).default('api'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    /** Prometheus `/metrics` listener (separate from PORT, never routed by the gateway). 0 = off. */
    METRICS_PORT: z.coerce.number().int().min(0).max(65_535).default(9464),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    /** Which upstream proxies may set X-Forwarded-For. Never `true` behind an untrusted edge. */
    TRUST_PROXY: trustProxy,
    /** Through PgBouncer (transaction pooling). Used by the app at runtime. */
    DATABASE_URL: z.url(),
    /** Straight to PostgreSQL. Migrations and session-level features only. */
    DATABASE_DIRECT_URL: z.url(),
    DATABASE_REPLICA_URL: z.url().optional(),
    /** Per-pod pool size. Keep small: PgBouncer multiplexes onto ~40 server connections. */
    DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
    /** Give up opening a connection after this long (unreachable DB → fast 503, not a hang). */
    DB_CONNECT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(60_000)
      .default(2000),
    /** Disable only in tests or in a consumer-only deployment. */
    OUTBOX_RELAY_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    /**
     * Shared secret for /internal/* (authz-agent snapshot). Unset ⇒ those routes answer 403.
     * Defense in depth: the routes must also stay off the public gateway.
     */
    INTERNAL_API_TOKEN: z.string().min(32).optional(),
    /** Serves Swagger UI at /docs. Off by default: the auth service should not advertise itself. */
    OPENAPI_ENABLED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    REDIS_URL: z.url(),
    /** One or more `nats://` URLs (comma-separated): the client fails over between them. */
    NATS_URL: z
      .string()
      .transform((raw) => raw.split(',').map((url) => url.trim()))
      .pipe(z.array(z.url({ protocol: /^nats$/ })).min(1)),
    /** `host[:port]` list: connect to Redis through Sentinel (REDIS_URL then gives db/password). */
    REDIS_SENTINELS: z
      .string()
      .regex(/^\s*[\w.-]+(:\d{1,5})?(\s*,\s*[\w.-]+(:\d{1,5})?)*\s*$/)
      .optional(),
    REDIS_SENTINEL_NAME: z.string().min(1).default('mymaster'),
    /** Worker role: run the audit writer loop. Off in tests (they drive one batch at a time). */
    AUDIT_WRITER_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    /** JetStream replicas of the audit stream (3 on a 3-node NATS cluster). */
    AUDIT_STREAM_REPLICAS: z.coerce.number().int().min(1).max(5).default(1),
    /** JetStream stream holding `audit.>` messages until the audit writer stores them. */
    AUDIT_STREAM: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .default('AUDIT'),
    /** Base URL of the frontend page that receives `?token=` from the verification email. */
    EMAIL_VERIFICATION_URL: z
      .url()
      .default('http://localhost:3001/verify-email'),
    /** Frontend login page, linked from the "account already exists" email. */
    APP_LOGIN_URL: z.url().default('http://localhost:3001/login'),
    /** Frontend page that receives `?token=` from the password-reset email. */
    PASSWORD_RESET_URL: z.url().default('http://localhost:3001/reset-password'),
    /** Frontend page that receives `?token=` from an organization invitation email. */
    ORG_INVITATION_URL: z
      .url()
      .default('http://localhost:3001/accept-invitation'),
    /** `log` prints emails (with their secret links) to the log: development only. */
    EMAIL_TRANSPORT: z.enum(['log', 'smtp']).default('log'),
    /** e.g. smtps://user:pass@smtp.provider.com:465 or smtp://localhost:1025 (Mailpit). */
    SMTP_URL: z.url().optional(),
    EMAIL_FROM: z.string().min(3).default('Cornal <no-reply@cornal.local>'),
    /** Concurrent Argon2 jobs per pod; defaults to the number of CPUs. */
    HASH_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(256).optional(),
    /** Read by libuv at process start (Argon2 runs on its threadpool). Declared here so the gate can match it. */
    UV_THREADPOOL_SIZE: z.coerce.number().int().min(1).max(1024).optional(),
    /** Optional server-side secret mixed into Argon2 (from a secret manager in production). */
    PASSWORD_PEPPER: z.string().min(32).optional(),
    /** Screen new passwords against HIBP (k-anonymity). Disable where outbound HTTP is not allowed. */
    PASSWORD_BREACH_CHECK: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    /** ES256 (P-256) PKCS#8 keys. Optional outside production: an ephemeral key is generated. */
    JWT_SIGNING_KEYS: SigningKeysSchema.optional(),
    /** AES-256-GCM keys for TOTP secrets. Optional outside production (a fixed, public dev key). */
    MFA_ENCRYPTION_KEYS: MfaKeysSchema.optional(),
    /** HMAC key for recovery codes. Optional outside production (a fixed, public dev key). */
    MFA_RECOVERY_CODE_KEY: z.string().min(32).optional(),
    /** Issuer shown by authenticator apps. */
    MFA_ISSUER: z.string().min(1).max(64).default('Cornal'),
    /** Google sign-in (Phase 9). Unset ⇒ the /auth/oidc/google routes answer 404. */
    GOOGLE_OIDC_CLIENT_ID: z.string().min(1).optional(),
    GOOGLE_OIDC_CLIENT_SECRET: z.string().min(1).optional(),
    /** Must match an authorized redirect URI of the Google OAuth client exactly. */
    GOOGLE_OIDC_REDIRECT_URI: z
      .url()
      .default('http://localhost:3000/auth/oidc/google/callback'),
    /** Google's endpoints; overridden only by tests (fake Google). */
    GOOGLE_OIDC_AUTHORIZATION_URL: z
      .url()
      .default('https://accounts.google.com/o/oauth2/v2/auth'),
    GOOGLE_OIDC_TOKEN_URL: z
      .url()
      .default('https://oauth2.googleapis.com/token'),
    GOOGLE_OIDC_JWKS_URL: z
      .url()
      .default('https://www.googleapis.com/oauth2/v3/certs'),
    /** Frontend page the OIDC callback redirects to (`?error=`, `?linked=`, `#mfaChallenge=`). */
    OIDC_RESULT_URL: z
      .url()
      .default('http://localhost:3001/auth/oidc/callback'),
    JWT_ISSUER: z.url().default('http://localhost:3000'),
    JWT_AUDIENCE: z.string().min(1).default('cornal-platform'),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce
      .number()
      .int()
      .min(60)
      .max(900)
      .default(600),
    /** Sliding: each refresh extends it, never past the absolute expiry. */
    REFRESH_IDLE_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(inSeconds(days(14))),
    REFRESH_ABSOLUTE_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(inSeconds(days(30))),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && env.JWT_SIGNING_KEYS === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SIGNING_KEYS'],
        message:
          'JWT_SIGNING_KEYS is required in production (ephemeral keys break every token on restart)',
      });
    }
    if (env.NODE_ENV === 'production') {
      for (const key of [
        'MFA_ENCRYPTION_KEYS',
        'MFA_RECOVERY_CODE_KEY',
      ] as const) {
        if (env[key] === undefined)
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `${key} is required in production (the dev fallback key is public)`,
          });
      }
    }
    if (env.REFRESH_ABSOLUTE_TTL_SECONDS < env.REFRESH_IDLE_TTL_SECONDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['REFRESH_ABSOLUTE_TTL_SECONDS'],
        message:
          'REFRESH_ABSOLUTE_TTL_SECONDS must be at least REFRESH_IDLE_TTL_SECONDS',
      });
    }
    if (env.NODE_ENV === 'production' && env.EMAIL_TRANSPORT === 'log') {
      ctx.addIssue({
        code: 'custom',
        path: ['EMAIL_TRANSPORT'],
        message:
          'The log transport writes secret links to logs; configure a real provider in production',
      });
    }
    if (
      (env.GOOGLE_OIDC_CLIENT_ID === undefined) !==
      (env.GOOGLE_OIDC_CLIENT_SECRET === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['GOOGLE_OIDC_CLIENT_SECRET'],
        message:
          'GOOGLE_OIDC_CLIENT_ID and GOOGLE_OIDC_CLIENT_SECRET must be set together',
      });
    }
    if (env.EMAIL_TRANSPORT === 'smtp' && env.SMTP_URL === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['SMTP_URL'],
        message: 'SMTP_URL is required when EMAIL_TRANSPORT=smtp',
      });
    }
  });

export type AppConfig = Readonly<z.infer<typeof EnvSchema>>;
export type AppRole = AppConfig['APP_ROLE'];

export const APP_CONFIG = Symbol('APP_CONFIG');

/** Parse once at boot. Reports every issue at the same time, never only the first. */
export function parseConfig(
  env: Readonly<Record<string, string | undefined>>,
): Result<AppConfig, string> {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) return err(z.prettifyError(parsed.error));
  return ok(Object.freeze(parsed.data));
}
