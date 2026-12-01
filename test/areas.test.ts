import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Service, NotPermittedError } from "../src/app/service.ts";
import { registry, type Area } from "../src/domain/area.ts";
import { customers, customersOf, customerAt, survivorOf, type CustomersState } from "../src/areas/customers.ts";
import { cases, openQueue, caseAt, type CasesState } from "../src/areas/cases.ts";
import { canonical } from "../src/domain/canonical.ts";
import type { Actor } from "../src/domain/events.ts";
import { INSURANCE } from "./packs.ts";

/**
 * The Phase 5 gate: a new area ships without touching the shell.
 *
 * The last two cases are the gate proper. One defines a whole area inside this
 * test file and runs it end to end, which is only possible if the shell takes
 * areas as data. The other reads the shell's own source and fails if it names
 * a business area, because an area that works but is also mentioned in the
 * core is an area the core was reopened for.
 */

const ADMIN: Actor = { userId: "u-admin", roleId: "admin" };
const AGENT: Actor = { userId: "u-agent", roleId: "service" };
const RM: Actor = { userId: "u-rm", roleId: "commercial" };

const AREAS = registry(customers as Area<never>, cases as Area<never>);

function seeded() {
  const service = new Service(":memory:", undefined, AREAS);
  service.publishPack(ADMIN, INSURANCE);
  service.createTenant(ADMIN, "t-1", "Acme", "insurance@1.0.0");
  return service;
}

test("a customer area folds its own events", () => {
  const service = seeded();
  service.record(RM, "customers", "t-1", "customer.recorded", { kind: "customer", id: "c-1" }, {
    name: "Ada Okafor",
  });
  service.record(RM, "customers", "t-1", "customer.segmented", { kind: "customer", id: "c-1" }, {
    segment: "retail",
  });
  service.record(RM, "customers", "t-1", "customer.interaction_logged", { kind: "customer", id: "c-1" }, {});

  const state = service.areaState<CustomersState>("customers");
  const record = customerAt(state, "t-1", "c-1");
  assert.equal(record?.name, "Ada Okafor");
  assert.equal(record?.segment, "retail");
  assert.equal(record?.interactions, 1);
  service.close();
});

test("a merged duplicate still resolves to the record that survived", () => {
  const service = seeded();
  for (const id of ["c-1", "c-2"]) {
    service.record(RM, "customers", "t-1", "customer.recorded", { kind: "customer", id }, { name: id });
  }
  service.record(RM, "customers", "t-1", "customer.merged", { kind: "customer", id: "c-2" }, {
    into: "c-1",
  });

  const state = service.areaState<CustomersState>("customers");
  assert.equal(customersOf(state, "t-1").length, 1, "the duplicate leaves the list");
  assert.equal(customersOf(state, "t-1", { includeDuplicates: true }).length, 2, "and is still there");
  assert.equal(survivorOf(state, "t-1", "c-2")?.id, "c-1");
  service.close();
});

test("a case runs its own state machine, and a closed case stays closed", () => {
  const service = seeded();
  const subject = { kind: "case", id: "k-1" };
  service.record(AGENT, "service", "t-1", "case.opened", subject, { customerId: "c-1", subject: "Late card" });
  service.record(AGENT, "service", "t-1", "case.assigned", subject, { assignee: "u-agent" });
  service.record(AGENT, "service", "t-1", "case.escalated", subject, {});
  service.record(AGENT, "service", "t-1", "case.resolved", subject, {});
  service.record(AGENT, "service", "t-1", "case.closed", subject, {});
  // An event the machine does not allow is folded away, not obeyed.
  service.record(AGENT, "service", "t-1", "case.escalated", subject, {});

  const held = caseAt(service.areaState<CasesState>("service"), "t-1", "k-1");
  assert.equal(held?.state, "closed");
  assert.equal(held?.escalations, 1, "the refused escalation did not count");
  assert.ok(held?.closedAt);
  service.close();
});

test("an area's commands are authorised like every other command", () => {
  const service = seeded();
  const portal: Actor = { userId: "u-cust", roleId: "customer" };
  assert.throws(
    () => service.record(portal, "customers", "t-1", "customer.recorded", { kind: "customer", id: "c-9" }, {}),
    NotPermittedError,
    "a role that cannot reach customers cannot write to it",
  );
  assert.equal(service.store.readSubject("t-1", "customer", "c-9").length, 0);
  service.close();
});

test("area state replays byte for byte with the rest", () => {
  const service = seeded();
  service.record(RM, "customers", "t-1", "customer.recorded", { kind: "customer", id: "c-1" }, { name: "A" });
  service.record(AGENT, "service", "t-1", "case.opened", { kind: "case", id: "k-1" }, {
    customerId: "c-1",
    subject: "x",
  });
  service.record(AGENT, "service", "t-1", "case.escalated", { kind: "case", id: "k-1" }, {});

  assert.equal(canonical(service.state), canonical(service.replayed()));
  assert.equal(openQueue(service.areaState<CasesState>("service"), "t-1").length, 1);
  service.close();
});

test("a brand-new area ships from outside src entirely", () => {
  // Field work orders, defined here and nowhere else. If this runs, the shell
  // takes areas as data: no file under src/ knows this area exists.
  interface WorkOrder {
    readonly id: string;
    readonly visits: number;
    readonly done: boolean;
  }
  interface FieldState {
    readonly orders: Readonly<Record<string, WorkOrder>>;
  }

  const field: Area<FieldState> = {
    id: "field",
    initial: { orders: {} },
    handles: ["workorder.raised", "workorder.visited", "workorder.completed"],
    apply(state, event) {
      const held = state.orders[event.subject.id];
      switch (event.type) {
        case "workorder.raised":
          return { orders: { ...state.orders, [event.subject.id]: { id: event.subject.id, visits: 0, done: false } } };
        case "workorder.visited":
          return held
            ? { orders: { ...state.orders, [event.subject.id]: { ...held, visits: held.visits + 1 } } }
            : state;
        case "workorder.completed":
          return held
            ? { orders: { ...state.orders, [event.subject.id]: { ...held, done: true } } }
            : state;
        default:
          return state;
      }
    },
  };

  const service = new Service(":memory:", undefined, registry(field as Area<never>));
  service.publishPack(ADMIN, INSURANCE);
  service.createTenant(ADMIN, "t-1", "Acme", "insurance@1.0.0");

  const inspector: Actor = { userId: "u-insp", roleId: "field" };
  const subject = { kind: "workorder", id: "w-1" };
  service.record(inspector, "field", "t-1", "workorder.raised", subject, {});
  service.record(inspector, "field", "t-1", "workorder.visited", subject, {});
  service.record(inspector, "field", "t-1", "workorder.visited", subject, {});
  service.record(inspector, "field", "t-1", "workorder.completed", subject, {});

  const held = service.areaState<FieldState>("field").orders["w-1"];
  assert.equal(held?.visits, 2);
  assert.equal(held?.done, true);
  assert.equal(canonical(service.state), canonical(service.replayed()), "and it replays like the rest");
  service.close();
});

test("the extension path names no business area", () => {
  // The other half of the gate, scoped to what the gate actually needs: the
  // store, the area plumbing and the dispatch an event goes through on its
  // way to an area. Those must know feature ids and nothing else.
  //
  // `service.ts` and the rest of `projector.ts` are deliberately not checked.
  // Onboarding, consent and notification were built into the core in Phase 2,
  // before areas existed, and still name their subjects. They are built-ins
  // carrying policy an area cannot reach, not an open door for new areas --
  // but they are also the reason this list is three files and not four.
  const blind = ["store/eventStore.ts", "domain/area.ts"];
  const names = ["customer", "case.", "workorder", "opportunity", "campaign", "knowledge", "onboarding"];
  const offenders: string[] = [];

  const codeOf = (file: string) =>
    readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), "utf8")
      .split("\n")
      .filter((line) => {
        const start = line.trimStart();
        return !start.startsWith("*") && !start.startsWith("//") && !start.startsWith("/*");
      })
      .join("\n");

  for (const file of blind) {
    const code = codeOf(file);
    for (const name of names) {
      if (code.includes(`"${name}`) || code.includes(`'${name}`)) offenders.push(`${file} names ${name}`);
    }
  }

  // And the dispatch itself: the block that hands an event to its area.
  const projector = codeOf("replay/projector.ts");
  const dispatch = projector.slice(projector.indexOf("const owners"), projector.indexOf("switch (event.type)"));
  for (const name of names) {
    if (dispatch.includes(name)) offenders.push(`the area dispatch names ${name}`);
  }

  assert.deepEqual(offenders, [], "the extension path knows feature ids, never what an area is for");
});

test("an area is readable before it has any events", () => {
  // A fresh service answers with the area's initial value rather than
  // throwing, so a first page load does not have to special-case emptiness.
  const service = seeded();
  assert.deepEqual(service.areaState<CustomersState>("customers"), customers.initial);
  assert.deepEqual(customersOf(service.areaState<CustomersState>("customers"), "t-1"), []);
  assert.deepEqual(openQueue(service.areaState<CasesState>("service"), "t-1"), []);
  service.close();
});

test("an area cannot claim an id another area already holds", () => {
  const one: Area<null> = { id: "customers", initial: null, handles: ["a"], apply: (s) => s };
  const two: Area<null> = { id: "customers", initial: null, handles: ["b"], apply: (s) => s };
  assert.throws(() => registry(one as Area<never>, two as Area<never>), /two areas claim customers/);
});

test("an unregistered area is refused rather than silently ignored", () => {
  const service = seeded();
  assert.throws(
    () => service.record(RM, "sales", "t-1", "lead.created", { kind: "lead", id: "l-1" }, {}),
    /no area is registered for sales/,
  );
  assert.throws(() => service.areaState("sales"), /no area is registered for sales/);
  service.close();
});
