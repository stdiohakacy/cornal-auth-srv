import { parseId } from '#src/shared/domain/id.js';
import type { User } from '../domain/user.js';
import type { UserRepository } from './ports.js';

/** Loads a user from an id given as a string; a malformed id reads as not found. */
export async function findUserById(
  users: UserRepository,
  rawId: string,
): Promise<User | undefined> {
  const id = parseId<'User'>(rawId);
  return id === undefined ? undefined : users.findById(id);
}
