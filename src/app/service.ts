import { EventStore, type Clock } from "../store/eventStore.ts";
import { apply, replay, userKey, EMPTY, type State, type User } from "../replay/projector.ts";
import {
  onboarding,
  applicationKey,
  consentKey,
  type Application,
  type OnboardingState,
} from "../areas/onboarding.ts";
import { authorize, isRoleId, type FeatureId, type RoleId } from "../domain/roles.ts";
import type { Area, AreaRegistry } from "../domain/area.ts";
import { checkDecision, canMove } from "../domain/onboarding.ts";
import { policyOf, validatePack, packRef, type SectorPack } from "../domain/sectorPack.ts";
import type { DocumentRef } from "../domain/evidence.ts";
import { checkSend, NO_CONSENT, type Channel } from "../domain/notification.ts";
import type { ConnectorSpec } from "../domain/connector.ts";
import { AI_ROLE, mayAiWrite } from "../domain/supervision.ts";
import { supervision, proposalAt, type SupervisionState } from "../areas/supervision.ts";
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

export class InvalidPackError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`the pack does not validate: ${problems.join("; ")}`);
    this.name = "InvalidPackError";
    this.problems = problems;
  }
}

/** A tenant whose pinned pack is missing or was never published. */
export class UnpinnedTenantError extends Error {
  constructor(tenantId: string, ref: string) {
    super(`tenant ${tenantId} pins ${ref}, which is not published`);
    this.name = "UnpinnedTenantError";
  }
}

/** An agent tried to append something that is not a proposal. */
/**
 * The areas the service brings itself.
 *
 * Exported because a caller replaying a log has to fold through the same set:
 * a replay that left one out would differ from the service's own state in the
 * areas map alone, which the Phase 1 gate reads as a divergence.
 */
export const BUILT_IN_AREAS: AreaRegistry = {
  [onboarding.id]: onboarding as Area<never>,
  [supervision.id]: supervision as Area<never>,
};

export class AgentMayNotWriteError extends Error {
  constructor(type: string) {
    super(`an agent may propose, not append ${type}`);
    this.name = "AgentMayNotWriteError";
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
  readonly #areas: AreaRegistry;
  #state: State = EMPTY;

  constructor(location = ":memory:", now?: Clock, areas: AreaRegistry = {}) {
    this.#store = now ? new EventStore(location, now) : new EventStore(location);
    // Onboarding ships with the service because its commands carry policy
    // that has to agree with its fold. A caller's areas are added to it.
    this.#areas = { ...BUILT_IN_AREAS, ...areas };
    // `replay` seeds each area's initial value before folding, so an empty
    // log and a full one both come back with every area present.
    this.#state = replay(this.#allEvents(), this.#areas);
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

    // Every command reaches the log through here, so this is where an agent is
    // held to proposing. A rule written into each command instead would be a
    // rule the next command forgets.
    if (actor.roleId === AI_ROLE && !mayAiWrite(type)) {
      const refusal = this.#store.append({
        tenantId,
        actor,
        type: "ai.write_refused",
        subject,
        payload: { attempted: type },
      });
      this.#state = apply(this.#state, refusal, this.#areas);
      throw new AgentMayNotWriteError(type);
    }

    const event = this.#store.append({ tenantId, actor, type, subject, payload });
    this.#state = apply(this.#state, event, this.#areas);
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

  /** Pin a tenant to a published pack version. An unpublished ref is refused. */
  pinSectorPack(actor: Actor, tenantId: string, sectorPack: string): StoredEvent {
    this.#requireTenant(tenantId);
    if (!this.#state.packs[sectorPack]) throw new UnpinnedTenantError(tenantId, sectorPack);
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

    // The policy is the tenant's pinned pack, resolved per request. Nothing
    // here knows which tenant it is serving, which is what lets a second
    // tenant behave differently with no code change.
    const policy = policyOf(this.#packOf(tenantId));
    const refusal = checkDecision(
      policy,
      {
        state: application.state,
        submittedBy: application.submittedBy,
        documentKinds: application.documents.map((doc) => doc.kind),
      },
      actor,
      decision,
    );
    if (refusal) {
      this.#emit(actor, "approvals", tenantId, "onboarding.decision_refused", {
        kind: "application",
        id: applicationId,
      }, { refusal: { ...refusal }, attempted: decision, policyId: policy.id });
      throw new PolicyRefusedError({ ...refusal });
    }

    return this.#emit(actor, "approvals", tenantId, "onboarding.decided", {
      kind: "application",
      id: applicationId,
    }, { decision, reason, policyId: policy.id });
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
    const consent = this.#onboarding().consents[consentKey(tenantId, customerId)] ?? NO_CONSENT;
    const refusal = checkSend(consent, channel, kind);
    const type = refusal ? "notification.suppressed" : "notification.sent";
    const payload: Record<string, Json> = { channel, template, kind };
    if (refusal) payload["reason"] = { ...refusal };
    return this.#emit(actor, "onboarding", tenantId, type, { kind: "customer", id: customerId }, payload);
  }

  // ---- sector packs ------------------------------------------------------

  /**
   * Publish a pack version. Published once, never edited.
   *
   * A pack that does not validate is refused before it reaches the log: an
   * invalid pack in the log would be a version a tenant could pin.
   */
  publishPack(actor: Actor, pack: SectorPack): StoredEvent {
    const problems = validatePack(pack);
    if (problems.length > 0) throw new InvalidPackError(problems.map((p) => `${p.at}: ${p.says}`));
    const ref = packRef(pack);
    if (this.#state.packs[ref]) throw new Error(`${ref} is already published; publish a new version`);
    // Packs are organisation-wide, so they are written to the publishing
    // tenant's stream and read by ref, not scoped to one tenant's data.
    return this.#emit(actor, "sectors", pack.id, "sector.pack_published", {
      kind: "pack",
      id: ref,
    }, { pack: { ...pack } as unknown as Json });
  }

  packOf(tenantId: string): SectorPack | undefined {
    const ref = this.#state.tenants[tenantId]?.sectorPack;
    return ref ? this.#state.packs[ref] : undefined;
  }

  #packOf(tenantId: string): SectorPack {
    const pack = this.packOf(tenantId);
    if (!pack) {
      const ref = this.#state.tenants[tenantId]?.sectorPack ?? "(none)";
      throw new UnpinnedTenantError(tenantId, ref);
    }
    return pack;
  }

  // ---- connectors --------------------------------------------------------

  registerConnector(actor: Actor, tenantId: string, spec: ConnectorSpec): StoredEvent {
    this.#requireTenant(tenantId);
    return this.#emit(actor, "integration", tenantId, "connector.registered", {
      kind: "connector",
      id: spec.id,
    }, { spec: { ...spec, deliverTypes: [...spec.deliverTypes] } as unknown as Json });
  }

  /**
   * Record what happened to one delivery. `error` null means it landed.
   *
   * Written by the dispatcher rather than by a handler, because the outcome is
   * only known after the far side answers, and both outcomes are events: a
   * failure that left no trace would make a degraded connector look idle.
   */
  recordDelivery(
    actor: Actor,
    tenantId: string,
    connectorId: string,
    forSeq: number,
    error: string | null,
  ): StoredEvent {
    const type = error === null ? "delivery.succeeded" : "delivery.failed";
    const payload: Record<string, Json> = { forSeq };
    if (error !== null) payload["error"] = error;
    return this.#emit(actor, "integration", tenantId, type, {
      kind: "connector",
      id: connectorId,
    }, payload);
  }

  // ---- supervised agents -------------------------------------------------

  /** An agent asks for an event to be appended. Nothing is appended but the ask. */
  propose(
    actor: Actor,
    tenantId: string,
    proposalId: string,
    ask: {
      skill: string;
      asks: { type: string; kind: string; id: string };
      change: Json;
      rationale: string;
    },
  ): StoredEvent {
    this.#requireTenant(tenantId);
    return this.#emit(actor, "ai", tenantId, "ai.proposed", { kind: "proposal", id: proposalId }, {
      skill: ask.skill,
      asks: { ...ask.asks },
      change: ask.change,
      rationale: ask.rationale,
    });
  }

  /**
   * A person decides a proposal, and only then is anything applied.
   *
   * The applied event carries the deciding person as its actor and cites the
   * proposal, so the record shows advice taken by somebody rather than an
   * agent acting. Approving appends the asked-for event first, so the decision
   * can name the sequence number it produced.
   */
  decideProposal(
    actor: Actor,
    tenantId: string,
    proposalId: string,
    decision: "approved" | "rejected",
    reason: string,
  ): StoredEvent {
    this.#requireTenant(tenantId);
    if (actor.roleId === AI_ROLE) throw new AgentMayNotWriteError("ai.proposal_decided");
    const proposal = proposalAt(this.#supervision(), tenantId, proposalId);
    if (!proposal) throw new Error(`no such proposal in ${tenantId}: ${proposalId}`);
    if (proposal.state !== "pending") throw new Error(`proposal ${proposalId} is already ${proposal.state}`);

    let appliedSeq: number | null = null;
    if (decision === "approved") {
      const applied = this.#emit(
        actor,
        "ai",
        tenantId,
        proposal.asks.type,
        { kind: proposal.asks.kind, id: proposal.asks.id },
        { ...(proposal.change as Record<string, Json>), viaProposal: proposalId },
      );
      appliedSeq = applied.seq;
    }

    const payload: Record<string, Json> = { decision, reason };
    if (appliedSeq !== null) payload["appliedSeq"] = appliedSeq;
    return this.#emit(actor, "ai", tenantId, "ai.proposal_decided", {
      kind: "proposal",
      id: proposalId,
    }, payload);
  }

  #supervision(): SupervisionState {
    return (this.#state.areas[supervision.id] ?? supervision.initial) as SupervisionState;
  }

  applicationOf(tenantId: string, applicationId: string): Application | undefined {
    return this.#onboarding().applications[applicationKey(tenantId, applicationId)];
  }

  #requireApplication(tenantId: string, applicationId: string): Application {
    this.#requireTenant(tenantId);
    const application = this.#onboarding().applications[applicationKey(tenantId, applicationId)];
    if (!application) throw new Error(`no such application in ${tenantId}: ${applicationId}`);
    return application;
  }

  /** The read side, tenant-scoped: a caller cannot ask for another tenant's users. */
  usersOf(tenantId: string): readonly User[] {
    return Object.values(this.#state.users).filter((user) => user.tenantId === tenantId);
  }

  /** Rebuild the whole state from the log, touching nothing held in memory. */
  replayed(): State {
    return replay(this.#allEvents(), this.#areas);
  }

  /**
   * Append an event belonging to a registered area.
   *
   * The one command an area needs, and the reason an area ships without a
   * handler here: it says which feature it is, which is checked the way every
   * other command is checked, and what happened. What that means is the area's
   * business, folded by the area's own reducer.
   */
  record(
    actor: Actor,
    area: FeatureId,
    tenantId: string,
    type: string,
    subject: { kind: string; id: string },
    payload: Record<string, Json> = {},
  ): StoredEvent {
    this.#requireTenant(tenantId);
    if (!this.#areas[area]) throw new Error(`no area is registered for ${area}`);
    return this.#emit(actor, area, tenantId, type, subject, payload);
  }

  /** The state of one area, as that area holds it. */
  areaState<S>(area: FeatureId): S {
    const held = this.#state.areas[area];
    if (held === undefined) throw new Error(`no area is registered for ${area}`);
    return held as S;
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

  /**
   * The onboarding area's state.
   *
   * Registered by the service itself rather than by a caller: the commands
   * below carry policy that has to agree with this fold, so the two ship
   * together. An area a caller adds is registered by the caller.
   */
  #onboarding(): OnboardingState {
    return (this.#state.areas[onboarding.id] ?? onboarding.initial) as OnboardingState;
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
