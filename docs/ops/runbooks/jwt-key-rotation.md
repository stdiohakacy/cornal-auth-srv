# Runbook — JWT signing key rotation

Access tokens are ES256 JWTs signed with the **first** key of `JWT_SIGNING_KEYS` (Secret
`auth-secrets`); every key in the list is published in `/.well-known/jwks.json`. The authz-agent
caches the JWKS and refreshes it every `AGENT_JWKS_REFRESH_MS` (5 min); an unknown `kid` triggers
at most one extra fetch per 30 s. Access tokens live `ACCESS_TOKEN_TTL_SECONDS` (10 min).
Generate a key: `node scripts/generate-signing-key.mjs`.

## Routine (quarterly)

Goal: no valid token is ever rejected.

1. **Publish the new key second.** Set `JWT_SIGNING_KEYS=[old, new]` in the secret manager, roll
   `auth-login` and `auth-api` (`kubectl -n cornal-auth rollout restart deploy/auth-login deploy/auth-api`).
   Tokens are still signed with `old`.
2. **Wait at least one agent refresh** (≥ 5 min; 10 min to be safe). Check: every gateway pod's
   JWKS contains the new `kid` (`curl -s https://auth.example.com/.well-known/jwks.json`).
3. **Promote.** Set `JWT_SIGNING_KEYS=[new, old]`, roll `auth-login` and `auth-api`. New tokens
   carry the new `kid`; old tokens keep verifying.
4. **Wait for the old tokens to expire**: access TTL (10 min) + one agent refresh (5 min).
5. **Retire.** Set `JWT_SIGNING_KEYS=[new]`, roll again. Delete the old key from the secret manager.

Verify: `authz_decisions_total{result="deny"}` shows no step change at steps 3 and 5.

## Emergency (key leaked)

Goal: tokens signed with the leaked key stop working now; users stay signed in through refresh
(refresh tokens are opaque and do not depend on the signing key).

1. Generate a new key. Set `JWT_SIGNING_KEYS=[new]` (the leaked key is **removed**, not demoted).
2. Roll `auth-login` and `auth-api`, then **roll the gateway** (`rollout restart deploy/gateway`):
   agents load the JWKS on start, so the leaked `kid` is unknown everywhere once the rollout ends.
3. Bump every organization epoch if forged tokens could have carried org claims:
   `pnpm ops:revoke -- --org <uuid>` per affected org (see `mass-revocation.md`).
4. If refresh tokens may also be exposed (e.g. a database dump): `pnpm ops:revoke -- --all-sessions`.

Verify: requests with the old `kid` get 401 at the gateway; `/auth/refresh` returns tokens with
the new `kid`.

## Rehearsal

| Date | Environment | How | Result |
|---|---|---|---|
| 2026-12-08 | Local compose gateway stack (Envoy + agent ×2 workers), JWKS refresh 2 s, access TTL 60 s | `pnpm build && pnpm test:chaos` › routine JWT rotation · emergency JWT rotation | Routine: 5 checks across the 4 steps, **0 rejected**. Emergency: old token rejected as soon as the agent restarted (3.6 s rollout incl. restart, 11 ms after ready); refresh returned a token with the new `kid` that passed Envoy. |
