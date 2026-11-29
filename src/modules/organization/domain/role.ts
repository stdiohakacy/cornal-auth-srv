import type { Permission } from '#src/contracts/permissions.js';
import { AggregateRoot } from '#src/shared/domain/aggregate-root.js';
import {
  createEvent,
  type DomainEvent,
} from '#src/shared/domain/domain-event.js';
import { newId } from '#src/shared/domain/id.js';
import { WatchedList } from '#src/shared/domain/watched-list.js';
import { err, ok, type Result } from '#src/shared/domain/result.js';
import type { RoleId } from './membership.js';
import { InvalidRoleKeyError } from './organization.errors.js';

const KEY_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/;
const RESERVED = new Set(['owner', 'admin', 'member']);

/** Key of a custom role, unique per organization. System role keys are reserved. */
export class RoleKey {
  private constructor(readonly value: string) {}

  static create(raw: string): Result<RoleKey, InvalidRoleKeyError> {
    return KEY_PATTERN.test(raw) && !RESERVED.has(raw)
      ? ok(new RoleKey(raw))
      : err(new InvalidRoleKeyError());
  }

  static fromPersistence(value: string): RoleKey {
    return new RoleKey(value);
  }
}

export class PermissionSet extends WatchedList<Permission> {
  constructor(initial: readonly Permission[]) {
    super(initial);
  }
  protected same(a: Permission, b: Permission): boolean {
    return a === b;
  }
}

export type RoleProps = {
  orgId: string;
  key: RoleKey;
  name: string;
  permissions: PermissionSet;
  createdAt: Date;
};

export type RoleEvent =
  | DomainEvent<
      'organization.role_created' | 'organization.role_deleted',
      { orgId: string; roleId: string; key: string }
    >
  | DomainEvent<
      'organization.role_updated',
      { orgId: string; roleId: string; name: string; permissions: string[] }
    >;

/** A custom role of one organization (system roles are code-defined and never loaded as Role). */
export class Role extends AggregateRoot<RoleId, RoleProps, RoleEvent> {
  private constructor(id: RoleId, props: RoleProps, version: number) {
    super(id, props, version);
  }

  static create(input: {
    orgId: string;
    key: RoleKey;
    name: string;
    permissions: readonly Permission[];
    now: Date;
  }): Role {
    const permissions = new PermissionSet([]);
    for (const code of input.permissions) permissions.add(code);
    const role = new Role(
      newId<'Role'>(),
      {
        orgId: input.orgId,
        key: input.key,
        name: input.name,
        permissions,
        createdAt: input.now,
      },
      0,
    );
    role.#raiseLifecycle('organization.role_created', input.now);
    return role;
  }

  static reconstitute(id: RoleId, props: RoleProps, version: number): Role {
    return new Role(id, props, version);
  }

  get orgId(): string {
    return this.props.orgId;
  }
  get key(): RoleKey {
    return this.props.key;
  }
  get name(): string {
    return this.props.name;
  }
  get permissions(): PermissionSet {
    return this.props.permissions;
  }

  /** One `role_updated` event when the name or the permissions actually changed. */
  update(input: { name?: string; permissions?: readonly Permission[] }): {
    changed: boolean;
    permissionsChanged: boolean;
  } {
    const renamed = input.name !== undefined && input.name !== this.props.name;
    if (input.name !== undefined) this.rename(input.name);
    const permissionsChanged = input.permissions
      ? this.setPermissions(input.permissions)
      : false;
    const changed = renamed || permissionsChanged;
    if (changed)
      this.raise(
        createEvent({
          type: 'organization.role_updated',
          aggregateType: 'Role',
          aggregateId: this.id,
          payload: {
            orgId: this.props.orgId,
            roleId: this.id,
            name: this.props.name,
            permissions: [...this.props.permissions.items],
          },
        }),
      );
    return { changed, permissionsChanged };
  }

  /** The repository deletes the row (refused while assigned); the event records it. */
  remove(): void {
    this.#raiseLifecycle('organization.role_deleted');
  }

  #raiseLifecycle(
    type: 'organization.role_created' | 'organization.role_deleted',
    now?: Date,
  ): void {
    this.raise(
      createEvent({
        type,
        aggregateType: 'Role',
        aggregateId: this.id,
        payload: {
          orgId: this.props.orgId,
          roleId: this.id,
          key: this.props.key.value,
        },
        ...(now ? { occurredAt: now } : {}),
      }),
    );
  }

  rename(name: string): void {
    this.props.name = name;
  }

  /** Returns true when the permission set actually changed. */
  setPermissions(next: readonly Permission[]): boolean {
    const wanted = new Set(next);
    const before = this.props.permissions.items;
    const toRemove = before.filter((code) => !wanted.has(code));
    const toAdd = [...wanted].filter(
      (code) => !this.props.permissions.has(code),
    );
    for (const code of toRemove) this.props.permissions.remove(code);
    for (const code of toAdd) this.props.permissions.add(code);
    return toRemove.length + toAdd.length > 0;
  }
}
