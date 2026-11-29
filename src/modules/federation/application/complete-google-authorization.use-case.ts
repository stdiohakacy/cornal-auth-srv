import { timingSafeEqual } from 'node:crypto';
import type {
  AuditRecorder,
  Clock,
  UnitOfWork,
} from '#src/shared/application/ports.js';
import type { DomainError } from '#src/shared/domain/domain-error.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import { FederatedIdentity } from '../domain/federated-identity.js';
import {
  AlreadyLinkedError,
  ExternalIdentityTakenError,
  FederatedAccountExistsError,
  FederatedAuthenticationFailedError,
  FederatedEmailUnverifiedError,
  OidcStateInvalidError,
  ProviderDisabledError,
} from '../domain/federation.errors.js';
import type {
  ExternalProfile,
  FederatedIdentityRepository,
  FederatedLoginOutcome,
  OidcProvider,
  OidcSecrets,
  OidcStateStore,
  SessionStarter,
  UserAccount,
  UserAccounts,
} from './ports.js';

/** RFC 8176 has no federated value; `fed` is what Entra ID emits. */
const AMR = ['fed'] as const;

export type CompletedAuthorization =
  | { readonly kind: 'signed_in'; readonly outcome: FederatedLoginOutcome }
  | { readonly kind: 'linked' };

type Client = { readonly ip: string | null; readonly userAgent: string | null };

const sameHash = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * Google callback. The state is consumed first, whatever happens next (single use). Then the
 * SD§3.5 linking rules: (1) known subject → its user; (2) email match with both sides verified →
 * auto-link; (3) match with either side unverified → refuse (sign in, then link from settings);
 * no match → a new social-only account for a verified email only.
 */
export class CompleteGoogleAuthorizationUseCase {
  constructor(
    private readonly provider: OidcProvider,
    private readonly states: OidcStateStore,
    private readonly secrets: OidcSecrets,
    private readonly identities: FederatedIdentityRepository,
    private readonly accounts: UserAccounts,
    private readonly sessions: SessionStarter,
    private readonly uow: UnitOfWork,
    private readonly clock: Clock,
    private readonly audit: AuditRecorder,
  ) {}

  async execute(
    input: {
      state: string | undefined;
      code: string | undefined;
      /** `error` query parameter from the provider (user denied consent, ...). */
      providerError: string | undefined;
      /** `cornal_oidc` cookie value. */
      binding: string | undefined;
    } & Client,
  ): Promise<Result<CompletedAuthorization, DomainError>> {
    if (!this.provider.enabled) return err(new ProviderDisabledError());
    const pending =
      input.state === undefined
        ? undefined
        : await this.states.consume(input.state);
    if (
      pending === undefined ||
      input.binding === undefined ||
      !sameHash(this.secrets.hash(input.binding), pending.bindingHash)
    )
      return err(new OidcStateInvalidError());
    const login = pending.intent.kind === 'login';
    if (input.providerError !== undefined || input.code === undefined) {
      const failed = new FederatedAuthenticationFailedError();
      return login ? this.#fail(failed, null) : err(failed);
    }

    const profile = await this.provider.exchange({
      code: input.code,
      codeVerifier: pending.codeVerifier,
      nonce: pending.nonce,
    });
    if (!profile.ok) return login ? this.#fail(profile.error, null) : profile;

    return pending.intent.kind === 'login'
      ? this.#signIn(profile.value, input)
      : this.#link(pending.intent.userId, profile.value);
  }

  /** A failed Google sign-in is a failed login (audit); a failed link from settings is not. */
  async #fail(
    error: DomainError,
    userId: string | null,
  ): Promise<Result<CompletedAuthorization, DomainError>> {
    await this.audit.record({
      action: 'session.login_failed',
      outcome: 'failure',
      subjectUserId: userId,
      metadata: { reason: 'federated', code: error.code },
    });
    return err(error);
  }

  async #signIn(
    profile: ExternalProfile,
    client: Client,
  ): Promise<Result<CompletedAuthorization, DomainError>> {
    const now = this.clock.now();
    const known = await this.identities.findBySubject(
      'google',
      profile.subject,
    );
    if (known) {
      const account = await this.accounts.find({ userId: known.userId });
      if (!account?.canAuthenticate)
        return this.#fail(
          new FederatedAuthenticationFailedError(),
          known.userId,
        );
      known.recordSignIn({ ...profile, now });
      await this.uow.run(async () => {
        await this.identities.save(known);
        return ok(undefined);
      });
      return this.#start(account, client);
    }

    const match =
      profile.email === null
        ? undefined
        : await this.accounts.find({ email: profile.email });
    if (match) {
      if (!profile.emailVerified || !match.emailVerified)
        return this.#fail(new FederatedAccountExistsError(), match.userId);
      if (!match.canAuthenticate)
        return this.#fail(
          new FederatedAuthenticationFailedError(),
          match.userId,
        );
      const linked = await this.#insert(match.userId, profile, true);
      return linked.ok
        ? this.#start(match, client)
        : this.#fail(linked.error, match.userId);
    }

    const email = profile.email;
    if (email === null || !profile.emailVerified)
      return this.#fail(new FederatedEmailUnverifiedError(), null);
    const created = await this.#guard(() =>
      this.uow.run(async () => {
        const user = await this.accounts.registerFederated(email);
        if (!user.ok) return user;
        await this.identities.save(
          this.#identity(user.value.userId, profile, false),
        );
        return ok(user.value);
      }),
    );
    if (!created.ok)
      return this.#fail(new FederatedAuthenticationFailedError(), null);
    return this.#start(created.value, client);
  }

  async #link(
    userId: string,
    profile: ExternalProfile,
  ): Promise<Result<CompletedAuthorization, DomainError>> {
    const account = await this.accounts.find({ userId });
    if (!account) return err(new FederatedAuthenticationFailedError());
    const known = await this.identities.findBySubject(
      'google',
      profile.subject,
    );
    if (known)
      return known.userId === userId
        ? ok({ kind: 'linked' })
        : err(new ExternalIdentityTakenError());
    const mine = await this.identities.listByUser(userId);
    if (mine.some((identity) => identity.provider === 'google'))
      return err(new AlreadyLinkedError());
    const linked = await this.#guard(() =>
      this.uow.run(async () => {
        await this.identities.save(this.#identity(userId, profile, false));
        return ok(undefined);
      }),
    );
    if (!linked.ok) return err(new ExternalIdentityTakenError());
    return ok({ kind: 'linked' });
  }

  /** Rule 2 auto-link. A lost race on the subject is a failed sign-in, never a 500. */
  async #insert(
    userId: string,
    profile: ExternalProfile,
    auto: boolean,
  ): Promise<Result<void, DomainError>> {
    const saved = await this.#guard(() =>
      this.uow.run(async () => {
        await this.identities.save(this.#identity(userId, profile, auto));
        return ok(undefined);
      }),
    );
    return saved.ok ? saved : err(new FederatedAuthenticationFailedError());
  }

  #identity(
    userId: string,
    profile: ExternalProfile,
    auto: boolean,
  ): FederatedIdentity {
    return FederatedIdentity.link({
      userId,
      provider: 'google',
      subject: profile.subject,
      email: profile.email,
      emailVerified: profile.emailVerified,
      auto,
      now: this.clock.now(),
    });
  }

  /** Turns the repository's unique-violation throw back into a result. */
  async #guard<T>(
    work: () => Promise<Result<T, DomainError>>,
  ): Promise<Result<T, DomainError>> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ExternalIdentityTakenError) return err(error);
      throw error;
    }
  }

  async #start(
    account: Pick<UserAccount, 'userId' | 'tokenVersion'>,
    client: Client,
  ): Promise<Result<CompletedAuthorization, DomainError>> {
    const outcome = await this.sessions.start({
      userId: account.userId,
      tokenVersion: account.tokenVersion,
      amr: AMR,
      ip: client.ip,
      userAgent: client.userAgent,
    });
    return ok({ kind: 'signed_in', outcome });
  }
}
