import { EventStore, type Clock } from "../store/eventStore.ts";
import { apply, replay, userKey, EMPTY, type State, type User } from "../replay/projector.ts";
import { authorize, isRoleId, type FeatureId, type RoleId } from "../domain/roles.ts";
import type { Actor, StoredEvent } from "../domain/events.ts";

export class NotPermittedError extends Error {
  constructor(role: RoleId, feature: FeatureId) {
    super(`role ${role} may not reach ${feature}`);
    this.name = "NotPermittedError";
  }
}

export class UnknownTenantError extends Error {
  constructor(tenantId: string) {
    super(`no such tenant: ${tenantId}`);
    this.name = "UnknownTenantError";
  }
}

/**
 * The write side: commands in, events out, state folded forward.
 *
 * Two rules hold everywhere here. A command checks `authorize` before it
 * writes, so permission is decided on this side of the wire and never in a
 * page. And a command changes state only by appending an event and folding it,
 * never by assigning to the state directly, which is what keeps the forward
 * state and a replayed state the same value.
 */
export class Service {
  readonly #store: EventStore;
  #state: State = EMPTY;

  constructor(location = ":memory:", now?: Clock) {
    this.#store = now ? new EventStore(location, now) : new EventStore(location);
    this.#state = replay(this.#allEvents());
  }

  get state(): State {
    return this.#state;
  }

  get store(): EventStore {
    return this.#store;
  }

  /** Append, fold, return. The only path by which state changes. */
  #emit(
    actor: Actor,
    feature: FeatureId,
    tenantId: string,
    type: string,
    subject: { kind: string; id: string },
    payload: Record<string, string>,
  ): StoredEvent {
    if (!authorize(actor.roleId, feature)) throw new NotPermittedError(actor.roleId, feature);
    const event = this.#store.append({ tenantId, actor, type, subject, payload });
    this.#state = apply(this.#state, event);
    return event;
  }

  createTenant(actor: Actor, tenantId: string, name: string, sectorPack: string): StoredEvent {
    return this.#emit(actor, "tenant", tenantId, "tenant.created", { kind: "tenant", id: tenantId }, {
      name,
      sectorPack,
    });
  }

  renameTenant(actor: Actor, tenantId: string, name: string): StoredEvent {
    this.#requireTenant(tenantId);
    return this.#emit(actor, "tenant", tenantId, "tenant.renamed", { kind: "tenant", id: tenantId }, { name });
  }

  pinSectorPack(actor: Actor, tenantId: string, sectorPack: string): StoredEvent {
    this.#requireTenant(tenantId);
    return this.#emit(actor, "sectors", tenantId, "tenant.pack_pinned", { kind: "tenant", id: tenantId }, {
      sectorPack,
    });
  }

  inviteUser(actor: Actor, tenantId: string, userId: string, email: string, roleId: string): StoredEvent {
    this.#requireTenant(tenantId);
    if (!isRoleId(roleId)) throw new TypeError(`no such role: ${roleId}`);
    return this.#emit(actor, "tenant", tenantId, "user.invited", { kind: "user", id: userId }, {
      email,
      roleId,
    });
  }

  changeUserRole(actor: Actor, tenantId: string, userId: string, roleId: string): StoredEvent {
    this.#requireUser(tenantId, userId);
    if (!isRoleId(roleId)) throw new TypeError(`no such role: ${roleId}`);
    return this.#emit(actor, "tenant", tenantId, "user.role_changed", { kind: "user", id: userId }, { roleId });
  }

  deactivateUser(actor: Actor, tenantId: string, userId: string): StoredEvent {
    this.#requireUser(tenantId, userId);
    return this.#emit(actor, "tenant", tenantId, "user.deactivated", { kind: "user", id: userId }, {});
  }

  /** The read side, tenant-scoped: a caller cannot ask for another tenant's users. */
  usersOf(tenantId: string): readonly User[] {
    return Object.values(this.#state.users).filter((user) => user.tenantId === tenantId);
  }

  /** Rebuild the whole state from the log, touching nothing held in memory. */
  replayed(): State {
    return replay(this.#allEvents());
  }

  #allEvents(): readonly StoredEvent[] {
    return this.#tenantIds().flatMap((id) => [...this.#store.read(id)]);
  }

  /**
   * Every tenant that has a stream, read from the log itself.
   *
   * Taken from the store rather than from the projection, so a replay does not
   * depend on the state it is meant to rebuild.
   */
  #tenantIds(): readonly string[] {
    return this.#store.tenantIds();
  }

  #requireTenant(tenantId: string): void {
    if (!this.#state.tenants[tenantId]) throw new UnknownTenantError(tenantId);
  }

  #requireUser(tenantId: string, userId: string): void {
    this.#requireTenant(tenantId);
    if (!this.#state.users[userKey(tenantId, userId)]) {
      throw new Error(`no such user in ${tenantId}: ${userId}`);
    }
  }

  close(): void {
    this.#store.close();
  }
}
