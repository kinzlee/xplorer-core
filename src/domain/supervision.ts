import type { Json } from "./canonical.ts";
import type { StoredEvent } from "./events.ts";
import type { RoleId } from "./roles.ts";

/**
 * What an agent may write, and what it may only ask for.
 *
 * The prototype had an AI command centre that acted and a breach screen that
 * reported afterwards, which makes the breach screen the control. Here the
 * control is earlier: an agent may append a proposal and nothing else, so a
 * breach is a refusal rather than a finding.
 */
export const AI_ROLE: RoleId = "agent";

/** The only types an actor wearing the AI role may append. */
export const AI_WRITABLE: readonly string[] = ["ai.proposed", "ai.withdrawn"];

export type ProposalState = "pending" | "approved" | "rejected" | "withdrawn";

export interface Proposal {
  readonly tenantId: string;
  readonly id: string;
  readonly skill: string;
  readonly proposedBy: string;
  readonly proposedAt: string;
  /** The event the proposal is asking a person to append. */
  readonly asks: { readonly type: string; readonly kind: string; readonly id: string };
  readonly change: Json;
  readonly rationale: string;
  readonly state: ProposalState;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly appliedSeq: number | null;
}

export function mayAiWrite(type: string): boolean {
  return AI_WRITABLE.includes(type);
}

/**
 * Every event an AI actor appended that it had no business appending.
 *
 * The gate, as something checkable over a whole history rather than over one
 * path: run it on any log, at any time, and it must come back empty. A new
 * command that forgot the rule shows up here even though no test named it.
 */
export function aiWritesOutsideProposals(
  events: Iterable<StoredEvent>,
): readonly StoredEvent[] {
  const offending: StoredEvent[] = [];
  for (const event of events) {
    if (event.actor.roleId === AI_ROLE && !mayAiWrite(event.type)) offending.push(event);
  }
  return offending;
}

/**
 * Every record change that cites a proposal but no person.
 *
 * The other half: a change made on an agent's advice must name the person who
 * accepted it, or the advice became the decision.
 */
export function changesWithoutADecider(
  events: Iterable<StoredEvent>,
): readonly StoredEvent[] {
  const offending: StoredEvent[] = [];
  for (const event of events) {
    const payload = event.payload as Record<string, Json | undefined>;
    if (payload["viaProposal"] === undefined) continue;
    if (event.actor.roleId === AI_ROLE) offending.push(event);
  }
  return offending;
}
