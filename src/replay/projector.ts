import type { Json } from "../domain/canonical.ts";
import type { StoredEvent } from "../domain/events.ts";
import type { RoleId } from "../domain/roles.ts";
import type { ApplicationState } from "../domain/onboarding.ts";
import type { DocumentRef } from "../domain/evidence.ts";
import { NO_CONSENT, type Channel, type ConsentState } from "../domain/notification.ts";
import type { SectorPack } from "../domain/sectorPack.ts";
import { healthOf, type ConnectorSpec, type Health } from "../domain/connector.ts";
import { areasByType, type AreaRegistry } from "../domain/area.ts";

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
 * An onboarding application, as the log leaves it.
 *
 * Every field is written by one event, so the record below is a reading of the
 * stream and never a place where a value is edited in passing. `decidedBy` and
 * `submittedBy` are both held because the pair is the approval: a record that
 * kept only the decider could not show that maker-checker was observed.
 */
export interface Application {
  readonly tenantId: string;
  readonly id: string;
  readonly customerName: string;
  readonly state: ApplicationState;
  readonly documents: readonly DocumentRef[];
  readonly submittedBy: string | null;
  readonly submittedAt: string | null;
  readonly decision: "approved" | "rejected" | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decidedUnder: string | null;
  readonly reason: string | null;
  readonly activatedAt: string | null;
  /** Attempts the policy refused, kept because a refused approval is evidence too. */
  readonly refusedAttempts: number;
}

export interface CustomerConsent extends ConsentState {
  readonly tenantId: string;
  readonly customerId: string;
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
  readonly applications: Readonly<Record<string, Application>>;
  readonly consents: Readonly<Record<string, CustomerConsent>>;
  /**
   * Published packs, by `id@version`.
   *
   * Organisation-wide rather than tenant-scoped: a pack is published once and
   * pinned by any number of tenants, so holding a copy per tenant would make
   * two tenants on the same version two different things.
   */
  readonly packs: Readonly<Record<string, SectorPack>>;
  /** Connectors by `tenantId/connectorId`, and what each has delivered. */
  readonly connectors: Readonly<Record<string, ConnectorRun>>;
  /**
   * State belonging to the registered areas, by area id.
   *
   * Held as `unknown` on purpose: the core keeps it, folds it through the
   * area that owns it, and never reads inside. An area that needed the core
   * to understand its shape would be a branch in the core by another name.
   */
  readonly areas: Readonly<Record<string, unknown>>;
}

/**
 * One connector's standing for one tenant.
 *
 * `delivered` is held as a sorted list rather than a set so a state stays
 * comparable by its canonical bytes, which the Phase 1 gate still asserts
 * over everything here.
 */
export interface ConnectorRun {
  readonly tenantId: string;
  readonly spec: ConnectorSpec;
  readonly delivered: readonly number[];
  readonly attempts: Readonly<Record<string, number>>;
  readonly consecutiveFailures: number;
  readonly lastError: string | null;
  readonly health: Health;
}

export const EMPTY: State = {
  tenants: {},
  users: {},
  applications: {},
  consents: {},
  packs: {},
  connectors: {},
  areas: {},
};

/** The key a user is held under: tenant first, so a key cannot collide. */
export function userKey(tenantId: string, userId: string): string {
  return `${tenantId}/${userId}`;
}

/** The same shape for applications and for consent, for the same reason. */
export function applicationKey(tenantId: string, applicationId: string): string {
  return `${tenantId}/${applicationId}`;
}

export function consentKey(tenantId: string, customerId: string): string {
  return `${tenantId}/${customerId}`;
}

export function connectorKey(tenantId: string, connectorId: string): string {
  return `${tenantId}/${connectorId}`;
}

/**
 * Fold one event into the state.
 *
 * An event type this build does not know is ignored rather than refused: a
 * replay of a log written by a newer build should still produce the state this
 * build can describe, not fail. The same reducer serves both the forward path
 * and the replay, which is the only reason the two can be compared at all.
 */
export function apply(state: State, event: StoredEvent, areas: AreaRegistry = {}): State {
  const payload = event.payload as Record<string, Json | undefined>;

  // An area's own types are folded by the area. The core's switch below never
  // sees them, which is what lets an area ship without reopening this file.
  const owners = areasByType(areas).get(event.type);
  if (owners) {
    let next = state;
    for (const id of owners) {
      const area = areas[id];
      if (!area) continue;
      const held = (next.areas[id] ?? area.initial) as never;
      next = { ...next, areas: { ...next.areas, [id]: area.apply(held, event) } };
    }
    return next;
  }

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

    case "onboarding.started": {
      const key = applicationKey(event.tenantId, event.subject.id);
      return {
        ...state,
        applications: {
          ...state.applications,
          [key]: {
            tenantId: event.tenantId,
            id: event.subject.id,
            customerName: String(payload["customerName"] ?? ""),
            state: "draft",
            documents: [],
            submittedBy: null,
            submittedAt: null,
            decision: null,
            decidedBy: null,
            decidedAt: null,
            decidedUnder: null,
            reason: null,
            activatedAt: null,
            refusedAttempts: 0,
          },
        },
      };
    }

    case "onboarding.document_attached": {
      const key = applicationKey(event.tenantId, event.subject.id);
      const application = state.applications[key];
      if (!application) return state;
      const document = payload["document"] as unknown as DocumentRef;
      return {
        ...state,
        applications: {
          ...state.applications,
          [key]: { ...application, documents: [...application.documents, document] },
        },
      };
    }

    case "onboarding.submitted": {
      const key = applicationKey(event.tenantId, event.subject.id);
      const application = state.applications[key];
      if (!application) return state;
      return {
        ...state,
        applications: {
          ...state.applications,
          [key]: {
            ...application,
            state: "submitted",
            submittedBy: event.actor.userId,
            submittedAt: event.recordedAt,
          },
        },
      };
    }

    case "onboarding.decided": {
      const key = applicationKey(event.tenantId, event.subject.id);
      const application = state.applications[key];
      if (!application) return state;
      const decision = String(payload["decision"]) as "approved" | "rejected";
      return {
        ...state,
        applications: {
          ...state.applications,
          [key]: {
            ...application,
            state: decision,
            decision,
            decidedBy: event.actor.userId,
            decidedAt: event.recordedAt,
            decidedUnder: String(payload["policyId"] ?? ""),
            reason: String(payload["reason"] ?? ""),
          },
        },
      };
    }

    case "onboarding.decision_refused": {
      const key = applicationKey(event.tenantId, event.subject.id);
      const application = state.applications[key];
      if (!application) return state;
      return {
        ...state,
        applications: {
          ...state.applications,
          [key]: { ...application, refusedAttempts: application.refusedAttempts + 1 },
        },
      };
    }

    case "onboarding.activated": {
      const key = applicationKey(event.tenantId, event.subject.id);
      const application = state.applications[key];
      if (!application) return state;
      return {
        ...state,
        applications: {
          ...state.applications,
          [key]: { ...application, state: "activated", activatedAt: event.recordedAt },
        },
      };
    }

    case "consent.captured": {
      const key = consentKey(event.tenantId, event.subject.id);
      const current = state.consents[key];
      return {
        ...state,
        consents: {
          ...state.consents,
          [key]: {
            ...NO_CONSENT,
            ...current,
            tenantId: event.tenantId,
            customerId: event.subject.id,
            channels: (payload["channels"] as unknown as Channel[]) ?? [],
            basis: String(payload["basis"] ?? ""),
          },
        },
      };
    }

    case "consent.withdrawn": {
      const key = consentKey(event.tenantId, event.subject.id);
      const current = state.consents[key];
      if (!current) return state;
      return { ...state, consents: { ...state.consents, [key]: { ...current, channels: [], basis: "withdrawn" } } };
    }

    case "consent.dnd_set": {
      const key = consentKey(event.tenantId, event.subject.id);
      const current = state.consents[key] ?? {
        ...NO_CONSENT,
        tenantId: event.tenantId,
        customerId: event.subject.id,
      };
      return {
        ...state,
        consents: { ...state.consents, [key]: { ...current, dnd: payload["dnd"] === true } },
      };
    }

    case "sector.pack_published": {
      const pack = payload["pack"] as unknown as SectorPack;
      // Published once: a second publish of the same ref is ignored rather
      // than allowed to overwrite the version a tenant already decided under.
      if (state.packs[event.subject.id]) return state;
      return { ...state, packs: { ...state.packs, [event.subject.id]: pack } };
    }

    case "connector.registered": {
      const key = connectorKey(event.tenantId, event.subject.id);
      if (state.connectors[key]) return state;
      return {
        ...state,
        connectors: {
          ...state.connectors,
          [key]: {
            tenantId: event.tenantId,
            spec: payload["spec"] as unknown as ConnectorSpec,
            delivered: [],
            attempts: {},
            consecutiveFailures: 0,
            lastError: null,
            health: "healthy",
          },
        },
      };
    }

    case "delivery.succeeded": {
      const key = connectorKey(event.tenantId, event.subject.id);
      const run = state.connectors[key];
      if (!run) return state;
      const seq = Number(payload["forSeq"]);
      // Delivering twice is not an error, and must not count twice: the
      // dispatcher may retry an attempt whose acknowledgement was lost.
      const delivered = run.delivered.includes(seq)
        ? run.delivered
        : [...run.delivered, seq].sort((a, b) => a - b);
      return {
        ...state,
        connectors: {
          ...state.connectors,
          [key]: {
            ...run,
            delivered,
            attempts: { ...run.attempts, [String(seq)]: (run.attempts[String(seq)] ?? 0) + 1 },
            consecutiveFailures: 0,
            lastError: null,
            health: "healthy",
          },
        },
      };
    }

    case "delivery.failed": {
      const key = connectorKey(event.tenantId, event.subject.id);
      const run = state.connectors[key];
      if (!run) return state;
      const seq = Number(payload["forSeq"]);
      const consecutiveFailures = run.consecutiveFailures + 1;
      return {
        ...state,
        connectors: {
          ...state.connectors,
          [key]: {
            ...run,
            attempts: { ...run.attempts, [String(seq)]: (run.attempts[String(seq)] ?? 0) + 1 },
            consecutiveFailures,
            lastError: String(payload["error"] ?? ""),
            health: healthOf(consecutiveFailures),
          },
        },
      };
    }

    default:
      return state;
  }
}

/** Rebuild a state from a log. The whole of what replay means. */
export function replay(events: Iterable<StoredEvent>, areas: AreaRegistry = {}): State {
  let state = seedAreas(areas);
  for (const event of events) state = apply(state, event, areas);
  return state;
}

/** An empty state carrying each area's initial value, so a read before any event works. */
export function seedAreas(areas: AreaRegistry): State {
  const seeded: Record<string, unknown> = {};
  for (const [id, area] of Object.entries(areas)) seeded[id] = area.initial;
  return { ...EMPTY, areas: seeded };
}
