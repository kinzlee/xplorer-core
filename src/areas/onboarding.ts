import type { Area } from "../domain/area.ts";
import type { Json } from "../domain/canonical.ts";
import type { ApplicationState } from "../domain/onboarding.ts";
import type { DocumentRef } from "../domain/evidence.ts";
import { NO_CONSENT, type Channel, type ConsentState } from "../domain/notification.ts";

/**
 * Onboarding, consent and notification, as an area rather than as core.
 *
 * These were built into the reducer in Phase 2, before areas existed, which
 * left the shell naming a customer and an application. They fold here now, so
 * the core holds this state the way it holds any other area's: by id, as
 * `unknown`, without reading inside.
 *
 * The commands stay on the service, because they carry what an area cannot
 * reach on its own -- the tenant's pinned pack, the maker-checker rule, the
 * consent gate. An area folds events; it does not decide whether one may be
 * written.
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

export interface OnboardingState {
  readonly applications: Readonly<Record<string, Application>>;
  readonly consents: Readonly<Record<string, CustomerConsent>>;
}

const EMPTY: OnboardingState = { applications: {}, consents: {} };

/** Tenant first, so a key cannot collide across tenants. */
export function applicationKey(tenantId: string, applicationId: string): string {
  return `${tenantId}/${applicationId}`;
}

export function consentKey(tenantId: string, customerId: string): string {
  return `${tenantId}/${customerId}`;
}

export const onboarding: Area<OnboardingState> = {
  id: "onboarding",
  initial: EMPTY,
  handles: [
    "onboarding.started",
    "onboarding.document_attached",
    "onboarding.submitted",
    "onboarding.decided",
    "onboarding.decision_refused",
    "onboarding.activated",
    "consent.captured",
    "consent.withdrawn",
    "consent.dnd_set",
  ],
  apply(state, event) {
    const payload = event.payload as Record<string, Json | undefined>;

    switch (event.type) {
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
      default:
        return state;
    }
  },
};
