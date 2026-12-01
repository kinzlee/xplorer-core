import { EventStore, type Clock } from "../store/eventStore.ts";
import {
  apply,
  replay,
  userKey,
  applicationKey,
  consentKey,
  EMPTY,
  type Application,
  type State,
  type User,
} from "../replay/projector.ts";
import { authorize, isRoleId, type FeatureId, type RoleId } from "../domain/roles.ts";
import { checkDecision, ONBOARDING_POLICY, canMove } from "../domain/onboarding.ts";
import type { DocumentRef } from "../domain/evidence.ts";
import { checkSend, NO_CONSENT, type Channel } from "../domain/notification.ts";
import type { Json } from "../domain/canonical.ts";
import type { Actor, StoredEvent } from "../domain/events.ts";

export class NotPermittedError extends Error {
  constructor(role: RoleId, feature: FeatureId) {
    super(`role ${role} may not reach ${feature}`);
    this.name = "NotPermittedError";
  }
}

/**
 * The policy refused a decision that the actor was otherwise allowed to make.
 *
 * Distinct from `NotPermittedError`, and logged where that is not. A role that
 * cannot reach `approvals` has no business writing to the log at all, so its
 * attempt leaves no trace. An approver who breaks maker-checker is doing
 * something a supervisor needs to see, so the attempt is recorded before this
 * is thrown.
 */
export class PolicyRefusedError extends Error {
  readonly refusal: Json;
  constructor(refusal: Json) {
    super(`policy refused the decision: ${JSON.stringify(refusal)}`);
    this.name = "PolicyRefusedError";
    this.refusal = refusal;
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
    payload: Record<string, Json>,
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

  // ---- onboarding -------------------------------------------------------

  startApplication(actor: Actor, tenantId: string, applicationId: string, customerName: string): StoredEvent {
    this.#requireTenant(tenantId);
    return this.#emit(actor, "onboarding", tenantId, "onboarding.started", {
      kind: "application",
      id: applicationId,
    }, { customerName });
  }

  /** Attach a document by reference. The bytes are hashed elsewhere and stay there. */
  attachDocument(actor: Actor, tenantId: string, applicationId: string, document: DocumentRef): StoredEvent {
    const application = this.#requireApplication(tenantId, applicationId);
    if (application.state !== "draft") {
      throw new Error(`documents attach to a draft, not to a ${application.state} application`);
    }
    return this.#emit(actor, "onboarding", tenantId, "onboarding.document_attached", {
      kind: "application",
      id: applicationId,
    }, { document: { ...document } });
  }

  submitApplication(actor: Actor, tenantId: string, applicationId: string): StoredEvent {
    const application = this.#requireApplication(tenantId, applicationId);
    if (!canMove(application.state, "submitted")) {
      throw new Error(`a ${application.state} application cannot be submitted`);
    }
    return this.#emit(actor, "onboarding", tenantId, "onboarding.submitted", {
      kind: "application",
      id: applicationId,
    }, { documentIds: application.documents.map((doc) => doc.id) });
  }

  /**
   * Decide an application under the onboarding policy.
   *
   * A refusal is appended before it is thrown, so the log shows that someone
   * tried: an approval refused for maker-checker is exactly the thing an audit
   * asks about, and a refusal that left no trace would answer it with silence.
   */
  decide(
    actor: Actor,
    tenantId: string,
    applicationId: string,
    decision: "approved" | "rejected",
    reason: string,
  ): StoredEvent {
    const application = this.#requireApplication(tenantId, applicationId);
    if (!authorize(actor.roleId, "approvals")) throw new NotPermittedError(actor.roleId, "approvals");

    const refusal = checkDecision(
      ONBOARDING_POLICY,
      {
        state: application.state,
        submittedBy: application.submittedBy,
        documentIds: application.documents.map((doc) => doc.id),
      },
      actor,
      decision,
    );
    if (refusal) {
      this.#emit(actor, "approvals", tenantId, "onboarding.decision_refused", {
        kind: "application",
        id: applicationId,
      }, { refusal: { ...refusal }, attempted: decision, policyId: ONBOARDING_POLICY.id });
      throw new PolicyRefusedError({ ...refusal });
    }

    return this.#emit(actor, "approvals", tenantId, "onboarding.decided", {
      kind: "application",
      id: applicationId,
    }, { decision, reason, policyId: ONBOARDING_POLICY.id });
  }

  activate(actor: Actor, tenantId: string, applicationId: string): StoredEvent {
    const application = this.#requireApplication(tenantId, applicationId);
    if (!canMove(application.state, "activated")) {
      throw new Error(`a ${application.state} application cannot be activated`);
    }
    return this.#emit(actor, "onboarding", tenantId, "onboarding.activated", {
      kind: "application",
      id: applicationId,
    }, {});
  }

  // ---- consent and notification ------------------------------------------

  captureConsent(
    actor: Actor,
    tenantId: string,
    customerId: string,
    channels: readonly Channel[],
    basis: string,
  ): StoredEvent {
    this.#requireTenant(tenantId);
    return this.#emit(actor, "onboarding", tenantId, "consent.captured", {
      kind: "customer",
      id: customerId,
    }, { channels: [...channels], basis });
  }

  withdrawConsent(actor: Actor, tenantId: string, customerId: string): StoredEvent {
    this.#requireTenant(tenantId);
    return this.#emit(actor, "onboarding", tenantId, "consent.withdrawn", {
      kind: "customer",
      id: customerId,
    }, {});
  }

  setDoNotDisturb(actor: Actor, tenantId: string, customerId: string, dnd: boolean): StoredEvent {
    this.#requireTenant(tenantId);
    return this.#emit(actor, "onboarding", tenantId, "consent.dnd_set", {
      kind: "customer",
      id: customerId,
    }, { dnd });
  }

  /**
   * Send on a channel, or record why it was held back.
   *
   * Both outcomes are events. A suppressed message that left no trace would
   * make `notification-history` a list of successes, which is the opposite of
   * what the screen is for.
   */
  notify(
    actor: Actor,
    tenantId: string,
    customerId: string,
    channel: Channel,
    template: string,
    kind: "transactional" | "marketing" = "transactional",
  ): StoredEvent {
    this.#requireTenant(tenantId);
    const consent = this.#state.consents[consentKey(tenantId, customerId)] ?? NO_CONSENT;
    const refusal = checkSend(consent, channel, kind);
    const type = refusal ? "notification.suppressed" : "notification.sent";
    const payload: Record<string, Json> = { channel, template, kind };
    if (refusal) payload["reason"] = { ...refusal };
    return this.#emit(actor, "onboarding", tenantId, type, { kind: "customer", id: customerId }, payload);
  }

  applicationOf(tenantId: string, applicationId: string): Application | undefined {
    return this.#state.applications[applicationKey(tenantId, applicationId)];
  }

  #requireApplication(tenantId: string, applicationId: string): Application {
    this.#requireTenant(tenantId);
    const application = this.#state.applications[applicationKey(tenantId, applicationId)];
    if (!application) throw new Error(`no such application in ${tenantId}: ${applicationId}`);
    return application;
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
