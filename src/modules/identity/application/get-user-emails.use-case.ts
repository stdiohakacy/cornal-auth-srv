import { parseId } from '#src/shared/domain/id.js';
import type { UserRepository } from './ports.js';

/** Façade for listings in other modules (e.g. organization members). */
export class GetUserEmailsUseCase {
  constructor(private readonly users: UserRepository) {}

  execute(input: {
    userIds: readonly string[];
  }): Promise<ReadonlyMap<string, string>> {
    // ids come from other modules' rows referencing users(id); a malformed one cannot match a
    // user, so it is dropped like an unknown one
    const ids = input.userIds.flatMap((raw) => parseId<'User'>(raw) ?? []);
    return this.users.emailsByIds(ids);
  }
}
