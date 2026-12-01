import type { Area } from "../domain/area.ts";
import type { Json } from "../domain/canonical.ts";
import type { Proposal, ProposalState } from "../domain/supervision.ts";

export interface SupervisionState {
  readonly proposals: Readonly<Record<string, Proposal>>;
  /** Refusals, kept because an agent that keeps trying is worth seeing. */
  readonly refusals: readonly { readonly at: string; readonly by: string; readonly type: string }[];
}

const EMPTY: SupervisionState = { proposals: {}, refusals: [] };

export function proposalKey(tenantId: string, proposalId: string): string {
  return `${tenantId}/${proposalId}`;
}

export const supervision: Area<SupervisionState> = {
  id: "ai",
  initial: EMPTY,
  handles: ["ai.proposed", "ai.withdrawn", "ai.proposal_decided", "ai.write_refused"],
  apply(state, event) {
    const payload = event.payload as Record<string, Json | undefined>;
    const at = proposalKey(event.tenantId, event.subject.id);
    const held = state.proposals[at];

    switch (event.type) {
      case "ai.proposed": {
        const asks = payload["asks"] as unknown as Proposal["asks"];
        return {
          ...state,
          proposals: {
            ...state.proposals,
            [at]: {
              tenantId: event.tenantId,
              id: event.subject.id,
              skill: String(payload["skill"] ?? ""),
              proposedBy: event.actor.userId,
              proposedAt: event.recordedAt,
              asks,
              change: payload["change"] ?? null,
              rationale: String(payload["rationale"] ?? ""),
              state: "pending",
              decidedBy: null,
              decidedAt: null,
              appliedSeq: null,
            },
          },
        };
      }

      case "ai.withdrawn":
        if (!held || held.state !== "pending") return state;
        return { ...state, proposals: { ...state.proposals, [at]: { ...held, state: "withdrawn" } } };

      case "ai.proposal_decided": {
        // A decided proposal is decided: a second decision changes nothing, so
        // a race cannot apply the same advice twice.
        if (!held || held.state !== "pending") return state;
        const decision = String(payload["decision"]) as ProposalState;
        const appliedSeq = payload["appliedSeq"];
        return {
          ...state,
          proposals: {
            ...state.proposals,
            [at]: {
              ...held,
              state: decision,
              decidedBy: event.actor.userId,
              decidedAt: event.recordedAt,
              appliedSeq: typeof appliedSeq === "number" ? appliedSeq : null,
            },
          },
        };
      }

      case "ai.write_refused":
        return {
          ...state,
          refusals: [
            ...state.refusals,
            { at: event.recordedAt, by: event.actor.userId, type: String(payload["attempted"] ?? "") },
          ],
        };

      default:
        return state;
    }
  },
};

export function pendingProposals(state: SupervisionState, tenantId: string): readonly Proposal[] {
  return Object.values(state.proposals).filter(
    (proposal) => proposal.tenantId === tenantId && proposal.state === "pending",
  );
}

export function proposalAt(
  state: SupervisionState,
  tenantId: string,
  id: string,
): Proposal | undefined {
  return state.proposals[proposalKey(tenantId, id)];
}
