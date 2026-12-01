import type { Area } from "../domain/area.ts";
import type { Json } from "../domain/canonical.ts";

export type CaseState = "open" | "escalated" | "resolved" | "closed";

export interface CaseRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly customerId: string;
  readonly subject: string;
  readonly state: CaseState;
  readonly assignee: string | null;
  readonly escalations: number;
  readonly openedAt: string;
  readonly closedAt: string | null;
}

export interface CasesState {
  readonly byKey: Readonly<Record<string, CaseRecord>>;
}

const EMPTY: CasesState = { byKey: {} };
const key = (tenantId: string, id: string) => `${tenantId}/${id}`;

/** A case may not reopen once closed: a closed case is answered by a new one. */
const NEXT: Readonly<Record<CaseState, readonly CaseState[]>> = {
  open: ["escalated", "resolved"],
  escalated: ["resolved"],
  resolved: ["closed", "escalated"],
  closed: [],
};

export const cases: Area<CasesState> = {
  id: "service",
  initial: EMPTY,
  handles: ["case.opened", "case.assigned", "case.escalated", "case.resolved", "case.closed"],
  apply(state, event) {
    const payload = event.payload as Record<string, Json | undefined>;
    const at = key(event.tenantId, event.subject.id);
    const held = state.byKey[at];

    const move = (to: CaseState, extra: Partial<CaseRecord> = {}): CasesState => {
      if (!held || !NEXT[held.state].includes(to)) return state;
      return { byKey: { ...state.byKey, [at]: { ...held, ...extra, state: to } } };
    };

    switch (event.type) {
      case "case.opened":
        return {
          byKey: {
            ...state.byKey,
            [at]: {
              tenantId: event.tenantId,
              id: event.subject.id,
              customerId: String(payload["customerId"] ?? ""),
              subject: String(payload["subject"] ?? ""),
              state: "open",
              assignee: null,
              escalations: 0,
              openedAt: event.recordedAt,
              closedAt: null,
            },
          },
        };
      case "case.assigned":
        if (!held) return state;
        return {
          byKey: { ...state.byKey, [at]: { ...held, assignee: String(payload["assignee"] ?? "") } },
        };
      case "case.escalated":
        return move("escalated", { escalations: (held?.escalations ?? 0) + 1 });
      case "case.resolved":
        return move("resolved");
      case "case.closed":
        return move("closed", { closedAt: event.recordedAt });
      default:
        return state;
    }
  },
};

export function casesOf(state: CasesState, tenantId: string): readonly CaseRecord[] {
  return Object.values(state.byKey).filter((record) => record.tenantId === tenantId);
}

export function caseAt(state: CasesState, tenantId: string, id: string): CaseRecord | undefined {
  return state.byKey[key(tenantId, id)];
}

/** The queue a workbench shows: everything not yet closed, oldest first. */
export function openQueue(state: CasesState, tenantId: string): readonly CaseRecord[] {
  return casesOf(state, tenantId)
    .filter((record) => record.state !== "closed")
    .sort((a, b) => (a.openedAt < b.openedAt ? -1 : a.openedAt > b.openedAt ? 1 : 0));
}
