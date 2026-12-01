import { test } from "node:test";
import assert from "node:assert/strict";

import { Service, AgentMayNotWriteError, NotPermittedError } from "../src/app/service.ts";
import { registry, type Area } from "../src/domain/area.ts";
import { customers, customerAt, type CustomersState } from "../src/areas/customers.ts";
import { pendingProposals, proposalAt, type SupervisionState } from "../src/areas/supervision.ts";
import { aiWritesOutsideProposals, changesWithoutADecider } from "../src/domain/supervision.ts";
import { canonical } from "../src/domain/canonical.ts";
import type { Actor } from "../src/domain/events.ts";
import { INSURANCE } from "./packs.ts";

/**
 * The Phase 6 gate: no AI action reaches a record unapproved.
 *
 * The last case is the gate proper, and it is an invariant rather than a path:
 * it walks the whole log and asserts no event an agent appended is anything
 * but a proposal. A command added later that forgot the rule fails it without
 * anyone writing a test for that command.
 */

const ADMIN: Actor = { userId: "u-admin", roleId: "admin" };
const RM: Actor = { userId: "u-rm", roleId: "commercial" };
const AGENT: Actor = { userId: "u-bot", roleId: "agent" };
const GOVERNANCE: Actor = { userId: "u-gov", roleId: "ai" };

function seeded() {
  const service = new Service(":memory:", undefined, registry(customers as Area<never>));
  service.publishPack(ADMIN, INSURANCE);
  service.createTenant(ADMIN, "t-1", "Acme", "insurance@1.0.0");
  service.record(RM, "customers", "t-1", "customer.recorded", { kind: "customer", id: "c-1" }, {
    name: "Ada Okafor",
  });
  return service;
}

function proposeSegment(service: Service, proposalId = "p-1") {
  return service.propose(AGENT, "t-1", proposalId, {
    skill: "segment-suggester",
    asks: { type: "customer.segmented", kind: "customer", id: "c-1" },
    change: { segment: "high-value" },
    rationale: "Three policies and no claims in 24 months",
  });
}

test("a proposal changes nothing by itself", () => {
  const service = seeded();
  proposeSegment(service);

  const held = customerAt(service.areaState<CustomersState>("customers"), "t-1", "c-1");
  assert.equal(held?.segment, null, "the record is untouched");
  assert.equal(pendingProposals(service.areaState<SupervisionState>("ai"), "t-1").length, 1);
  service.close();
});

test("approving applies the change, attributed to the person who approved", () => {
  const service = seeded();
  proposeSegment(service);
  service.decideProposal(GOVERNANCE, "t-1", "p-1", "approved", "Matches the segment rules");

  const held = customerAt(service.areaState<CustomersState>("customers"), "t-1", "c-1");
  assert.equal(held?.segment, "high-value");

  const applied = service.store
    .readSubject("t-1", "customer", "c-1")
    .find((event) => event.type === "customer.segmented");
  assert.equal(applied?.actor.userId, "u-gov", "the person is the actor, not the agent");
  assert.equal(applied?.actor.roleId, "ai");
  assert.equal((applied?.payload as Record<string, unknown>)["viaProposal"], "p-1");

  const proposal = proposalAt(service.areaState<SupervisionState>("ai"), "t-1", "p-1");
  assert.equal(proposal?.state, "approved");
  assert.equal(proposal?.appliedSeq, applied?.seq, "the decision names what it produced");
  service.close();
});

test("rejecting applies nothing", () => {
  const service = seeded();
  proposeSegment(service);
  service.decideProposal(GOVERNANCE, "t-1", "p-1", "rejected", "Too few policies");

  assert.equal(customerAt(service.areaState<CustomersState>("customers"), "t-1", "c-1")?.segment, null);
  assert.equal(proposalAt(service.areaState<SupervisionState>("ai"), "t-1", "p-1")?.state, "rejected");
  service.close();
});

test("an agent writing directly is refused, and the attempt is logged", () => {
  const service = seeded();
  assert.throws(
    () => service.record(AGENT, "ai", "t-1", "customer.segmented", { kind: "customer", id: "c-1" }, {
      segment: "high-value",
    }),
    AgentMayNotWriteError,
  );

  const refusals = service.areaState<SupervisionState>("ai").refusals;
  assert.equal(refusals.length, 1);
  assert.equal(refusals[0]?.by, "u-bot");
  assert.equal(refusals[0]?.type, "customer.segmented");
  assert.equal(customerAt(service.areaState<CustomersState>("customers"), "t-1", "c-1")?.segment, null);
  service.close();
});

test("an agent cannot reach an area it has no feature for", () => {
  const service = seeded();
  // Refused for the feature before the agent rule is even consulted.
  assert.throws(
    () => service.record(AGENT, "customers", "t-1", "customer.renamed", { kind: "customer", id: "c-1" }, {}),
    NotPermittedError,
  );
  service.close();
});

test("an agent cannot decide its own proposal", () => {
  const service = seeded();
  proposeSegment(service);
  assert.throws(
    () => service.decideProposal(AGENT, "t-1", "p-1", "approved", "mine"),
    AgentMayNotWriteError,
  );
  assert.equal(proposalAt(service.areaState<SupervisionState>("ai"), "t-1", "p-1")?.state, "pending");
  service.close();
});

test("a proposal is decided once", () => {
  const service = seeded();
  proposeSegment(service);
  service.decideProposal(GOVERNANCE, "t-1", "p-1", "approved", "ok");
  assert.throws(
    () => service.decideProposal(GOVERNANCE, "t-1", "p-1", "rejected", "changed my mind"),
    /already approved/,
  );
  service.close();
});

test("proposals replay byte for byte with the rest", () => {
  const service = seeded();
  proposeSegment(service, "p-1");
  proposeSegment(service, "p-2");
  service.decideProposal(GOVERNANCE, "t-1", "p-1", "approved", "ok");
  service.decideProposal(GOVERNANCE, "t-1", "p-2", "rejected", "duplicate");
  assert.equal(canonical(service.state), canonical(service.replayed()));
  service.close();
});

test("no agent write in the whole log is anything but a proposal", () => {
  // The gate, as an invariant over the history rather than over one path.
  const service = seeded();
  proposeSegment(service, "p-1");
  service.decideProposal(GOVERNANCE, "t-1", "p-1", "approved", "ok");
  proposeSegment(service, "p-2");
  try {
    service.record(AGENT, "ai", "t-1", "customer.renamed", { kind: "customer", id: "c-1" }, {});
  } catch {
    // refused, and the refusal itself is in the log below
  }
  service.record(RM, "customers", "t-1", "customer.interaction_logged", { kind: "customer", id: "c-1" }, {});

  const log = service.store.read("t-1");
  assert.deepEqual(
    aiWritesOutsideProposals(log).map((event) => event.type),
    ["ai.write_refused"],
    "only the refusal, which the service writes as the agent to say who tried",
  );
  assert.deepEqual(changesWithoutADecider(log), [], "nothing citing a proposal was written by an agent");
  service.close();
});
