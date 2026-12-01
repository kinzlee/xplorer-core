import type { Area } from "../domain/area.ts";
import type { Json } from "../domain/canonical.ts";
import type { StoredEvent } from "../domain/events.ts";

export interface CustomerRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly name: string;
  readonly segment: string | null;
  readonly duplicateOf: string | null;
  readonly interactions: number;
}

export interface CustomersState {
  readonly byKey: Readonly<Record<string, CustomerRecord>>;
}

const EMPTY: CustomersState = { byKey: {} };

const key = (tenantId: string, id: string) => `${tenantId}/${id}`;

/**
 * Customers: the 360 record, its segment, and the duplicates the review screen
 * resolves.
 *
 * Nothing in the shell was changed to add this. The area names the feature it
 * belongs to, declares the types it folds, and keeps its own shape.
 */
export const customers: Area<CustomersState> = {
  id: "customers",
  initial: EMPTY,
  handles: [
    "customer.recorded",
    "customer.renamed",
    "customer.segmented",
    "customer.merged",
    "customer.interaction_logged",
  ],
  apply(state, event) {
    const payload = event.payload as Record<string, Json | undefined>;
    const at = key(event.tenantId, event.subject.id);
    const held = state.byKey[at];

    switch (event.type) {
      case "customer.recorded":
        return {
          byKey: {
            ...state.byKey,
            [at]: {
              tenantId: event.tenantId,
              id: event.subject.id,
              name: String(payload["name"] ?? ""),
              segment: null,
              duplicateOf: null,
              interactions: 0,
            },
          },
        };
      case "customer.renamed":
        if (!held) return state;
        return { byKey: { ...state.byKey, [at]: { ...held, name: String(payload["name"] ?? held.name) } } };
      case "customer.segmented":
        if (!held) return state;
        return { byKey: { ...state.byKey, [at]: { ...held, segment: String(payload["segment"] ?? "") } } };
      case "customer.merged": {
        // The duplicate keeps its record and points at the survivor, so a link
        // held elsewhere still resolves rather than dangling.
        if (!held) return state;
        return {
          byKey: { ...state.byKey, [at]: { ...held, duplicateOf: String(payload["into"] ?? "") } },
        };
      }
      case "customer.interaction_logged":
        if (!held) return state;
        return { byKey: { ...state.byKey, [at]: { ...held, interactions: held.interactions + 1 } } };
      default:
        return state;
    }
  },
};

/** The customers of one tenant, duplicates left out unless asked for. */
export function customersOf(
  state: CustomersState,
  tenantId: string,
  { includeDuplicates = false } = {},
): readonly CustomerRecord[] {
  return Object.values(state.byKey)
    .filter((record) => record.tenantId === tenantId)
    .filter((record) => includeDuplicates || record.duplicateOf === null);
}

export function customerAt(
  state: CustomersState,
  tenantId: string,
  id: string,
): CustomerRecord | undefined {
  return state.byKey[key(tenantId, id)];
}

/** Follow a merge chain to the record that survived. */
export function survivorOf(
  state: CustomersState,
  tenantId: string,
  id: string,
  hops = 8,
): CustomerRecord | undefined {
  let record = customerAt(state, tenantId, id);
  let left = hops;
  while (record?.duplicateOf && left > 0) {
    record = customerAt(state, tenantId, record.duplicateOf);
    left -= 1;
  }
  return record;
}

export type { StoredEvent };
