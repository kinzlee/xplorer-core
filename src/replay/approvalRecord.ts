import type { Json } from "../domain/canonical.ts";
import type { StoredEvent } from "../domain/events.ts";
import type { DocumentRef } from "../domain/evidence.ts";
import type { RoleId } from "../domain/roles.ts";

/** An attempt the policy turned down, with who made it and why it failed. */
export interface RefusedAttempt {
  readonly at: string;
  readonly by: string;
  readonly role: RoleId;
  readonly attempted: string;
  readonly refusal: Json;
}

/**
 * Everything an audit asks about one decision, read from the stream alone.
 *
 * The question this answers is "who approved this, when, on what evidence, and
 * under which rule". Every field comes from an event about this application:
 * no projection is consulted and no row is read, so the record is as good
 * after a restore as it was the day it was decided.
 */
export interface ApprovalRecord {
  readonly tenantId: string;
  readonly applicationId: string;
  readonly customerName: string;
  readonly policyId: string | null;
  readonly submittedBy: string | null;
  readonly submittedAt: string | null;
  readonly decision: "approved" | "rejected" | null;
  readonly decidedBy: string | null;
  readonly decidedRole: RoleId | null;
  readonly decidedAt: string | null;
  readonly reason: string | null;
  /**
   * The documents the decision was taken on: those attached before it, and
   * only those. A document added afterwards is not evidence for a decision
   * that could not have seen it, and a record that listed it would read as
   * though the decider had.
   */
  readonly evidence: readonly DocumentRef[];
  readonly evidenceAddedAfter: readonly DocumentRef[];
  readonly refusedAttempts: readonly RefusedAttempt[];
  readonly activatedAt: string | null;
  /** Whether maker and checker are two people, as the policy required. */
  readonly makerCheckerHeld: boolean;
}

/**
 * Rebuild the approval from the events about one application.
 *
 * Takes the stream rather than a store, so it can run over a replay, over a
 * restored backup, or over the rows of an export. `null` means these events do
 * not describe an application.
 */
export function reconstructApproval(events: readonly StoredEvent[]): ApprovalRecord | null {
  const started = events.find((event) => event.type === "onboarding.started");
  if (!started) return null;

  const attached: { document: DocumentRef; seq: number }[] = [];
  const refusedAttempts: RefusedAttempt[] = [];
  let customerName = String(payloadOf(started)["customerName"] ?? "");
  let submittedBy: string | null = null;
  let submittedAt: string | null = null;
  let decision: "approved" | "rejected" | null = null;
  let decidedBy: string | null = null;
  let decidedRole: RoleId | null = null;
  let decidedAt: string | null = null;
  let decidedSeq: number | null = null;
  let policyId: string | null = null;
  let reason: string | null = null;
  let activatedAt: string | null = null;

  for (const event of events) {
    const payload = payloadOf(event);
    switch (event.type) {
      case "onboarding.started":
        customerName = String(payload["customerName"] ?? customerName);
        break;
      case "onboarding.document_attached":
        attached.push({ document: payload["document"] as unknown as DocumentRef, seq: event.seq });
        break;
      case "onboarding.submitted":
        submittedBy = event.actor.userId;
        submittedAt = event.recordedAt;
        break;
      case "onboarding.decided":
        decision = String(payload["decision"]) as "approved" | "rejected";
        decidedBy = event.actor.userId;
        decidedRole = event.actor.roleId;
        decidedAt = event.recordedAt;
        decidedSeq = event.seq;
        policyId = String(payload["policyId"] ?? "");
        reason = String(payload["reason"] ?? "");
        break;
      case "onboarding.decision_refused":
        refusedAttempts.push({
          at: event.recordedAt,
          by: event.actor.userId,
          role: event.actor.roleId,
          attempted: String(payload["attempted"] ?? ""),
          refusal: payload["refusal"] ?? null,
        });
        break;
      case "onboarding.activated":
        activatedAt = event.recordedAt;
        break;
      default:
        break;
    }
  }

  const cutoff = decidedSeq ?? Number.POSITIVE_INFINITY;
  return {
    tenantId: started.tenantId,
    applicationId: started.subject.id,
    customerName,
    policyId,
    submittedBy,
    submittedAt,
    decision,
    decidedBy,
    decidedRole,
    decidedAt,
    reason,
    evidence: attached.filter((entry) => entry.seq < cutoff).map((entry) => entry.document),
    evidenceAddedAfter: attached.filter((entry) => entry.seq > cutoff).map((entry) => entry.document),
    refusedAttempts,
    activatedAt,
    makerCheckerHeld: decidedBy !== null && submittedBy !== null && decidedBy !== submittedBy,
  };
}

function payloadOf(event: StoredEvent): Record<string, Json | undefined> {
  return event.payload as Record<string, Json | undefined>;
}
