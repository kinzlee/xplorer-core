import type { Json } from "../domain/canonical.ts";
import type { StoredEvent } from "../domain/events.ts";
import type { RoleId } from "../domain/roles.ts";

export interface Tenant {
  readonly id: string;
  readonly name: string;
  readonly sectorPack: string;
  readonly createdAt: string;
}

export interface User {
  readonly tenantId: string;
  readonly id: string;
  readonly email: string;
  readonly roleId: RoleId;
  readonly active: boolean;
}

/**
 * Everything the service knows, as a value.
 *
 * Held as plain records so a state is comparable by its canonical bytes, which
 * is what the Phase 1 gate asserts. Nothing here is a class or carries a
 * reference to the store: a state built by applying commands and a state built
 * by replaying the log have to be the same kind of thing.
 */
export interface State {
  readonly tenants: Readonly<Record<string, Tenant>>;
  readonly users: Readonly<Record<string, User>>;
}

export const EMPTY: State = { tenants: {}, users: {} };

/** The key a user is held under: tenant first, so a key cannot collide. */
export function userKey(tenantId: string, userId: string): string {
  return `${tenantId}/${userId}`;
}

/**
 * Fold one event into the state.
 *
 * An event type this build does not know is ignored rather than refused: a
 * replay of a log written by a newer build should still produce the state this
 * build can describe, not fail. The same reducer serves both the forward path
 * and the replay, which is the only reason the two can be compared at all.
 */
export function apply(state: State, event: StoredEvent): State {
  const payload = event.payload as Record<string, Json | undefined>;

  switch (event.type) {
    case "tenant.created":
      return {
        ...state,
        tenants: {
          ...state.tenants,
          [event.subject.id]: {
            id: event.subject.id,
            name: String(payload["name"] ?? ""),
            sectorPack: String(payload["sectorPack"] ?? ""),
            createdAt: event.recordedAt,
          },
        },
      };

    case "tenant.renamed": {
      const current = state.tenants[event.subject.id];
      if (!current) return state;
      return {
        ...state,
        tenants: {
          ...state.tenants,
          [event.subject.id]: { ...current, name: String(payload["name"] ?? current.name) },
        },
      };
    }

    case "tenant.pack_pinned": {
      const current = state.tenants[event.subject.id];
      if (!current) return state;
      return {
        ...state,
        tenants: {
          ...state.tenants,
          [event.subject.id]: {
            ...current,
            sectorPack: String(payload["sectorPack"] ?? current.sectorPack),
          },
        },
      };
    }

    case "user.invited": {
      const key = userKey(event.tenantId, event.subject.id);
      return {
        ...state,
        users: {
          ...state.users,
          [key]: {
            tenantId: event.tenantId,
            id: event.subject.id,
            email: String(payload["email"] ?? ""),
            roleId: String(payload["roleId"] ?? "") as RoleId,
            active: true,
          },
        },
      };
    }

    case "user.role_changed": {
      const key = userKey(event.tenantId, event.subject.id);
      const current = state.users[key];
      if (!current) return state;
      return {
        ...state,
        users: { ...state.users, [key]: { ...current, roleId: String(payload["roleId"]) as RoleId } },
      };
    }

    case "user.deactivated": {
      const key = userKey(event.tenantId, event.subject.id);
      const current = state.users[key];
      if (!current) return state;
      return { ...state, users: { ...state.users, [key]: { ...current, active: false } } };
    }

    default:
      return state;
  }
}

/** Rebuild a state from a log. The whole of what replay means. */
export function replay(events: Iterable<StoredEvent>): State {
  let state = EMPTY;
  for (const event of events) state = apply(state, event);
  return state;
}
