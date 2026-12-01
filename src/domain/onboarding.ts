import type { RoleId } from "./roles.ts";

/**
 * The states an onboarding application passes through.
 *
 * `draft` and `submitted` are the maker's side, `approved` and `rejected` the
 * checker's, `activated` the handoff that follows an approval. There is no
 * edge back into `draft`: a rejected application is answered by starting
 * another, so the log of the first stays readable as what happened.
 */
export type ApplicationState = "draft" | "submitted" | "approved" | "rejected" | "activated";

export const TRANSITIONS: Readonly<Record<ApplicationState, readonly ApplicationState[]>> = {
  draft: ["submitted"],
  submitted: ["approved", "rejected"],
  approved: ["activated"],
  rejected: [],
  activated: [],
};

export function canMove(from: ApplicationState, to: ApplicationState): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * Who may decide an application, and the rule that the decider is not the
 * submitter.
 *
 * Maker-checker is the whole point of the approval screens in the handover: an
 * approval signed by the person who raised it is not an approval. The rule is
 * here rather than in a handler so that the reconstruction can state which
 * policy a past decision was taken under.
 */
export interface ApprovalPolicy {
  /** The pack and version this policy came from, as `insurance@1.0.0`. */
  readonly id: string;
  readonly deciderRoles: readonly RoleId[];
  readonly makerMayCheck: boolean;
  /**
   * The document kinds that must be attached before a decision.
   *
   * Kinds rather than a count: two passports are not a passport and a utility
   * bill, and a sector that wants a BVN wants that document, not a third one.
   */
  readonly requiredDocumentKinds: readonly string[];
}

export type Refusal =
  | { readonly kind: "wrong_state"; readonly from: ApplicationState; readonly to: ApplicationState }
  | { readonly kind: "role_may_not_decide"; readonly role: RoleId }
  | { readonly kind: "maker_may_not_check"; readonly userId: string }
  | { readonly kind: "missing_documents"; readonly missing: readonly string[] };

/**
 * Whether this actor may decide this application, and why not when they may not.
 *
 * Returns the reason rather than a boolean so the caller can log a refusal that
 * says what was wrong. A refusal that reads "not permitted" tells a supervisor
 * reading the log nothing about what to fix.
 */
export function checkDecision(
  policy: ApprovalPolicy,
  application: {
    state: ApplicationState;
    submittedBy: string | null;
    documentKinds: readonly string[];
  },
  decider: { userId: string; roleId: RoleId },
  to: "approved" | "rejected",
): Refusal | null {
  if (!canMove(application.state, to)) {
    return { kind: "wrong_state", from: application.state, to };
  }
  if (!policy.deciderRoles.includes(decider.roleId)) {
    return { kind: "role_may_not_decide", role: decider.roleId };
  }
  if (!policy.makerMayCheck && application.submittedBy === decider.userId) {
    return { kind: "maker_may_not_check", userId: decider.userId };
  }
  const held = new Set(application.documentKinds);
  const missing = policy.requiredDocumentKinds.filter((kind) => !held.has(kind));
  if (missing.length > 0) return { kind: "missing_documents", missing };
  return null;
}
