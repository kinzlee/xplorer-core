import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Service } from "../src/app/service.ts";
import { Dispatcher, type Connector } from "../src/app/dispatcher.ts";
import { connectorKey } from "../src/replay/projector.ts";
import { DEGRADE_AFTER, type Delivery } from "../src/domain/connector.ts";
import { canonical } from "../src/domain/canonical.ts";
import { digestOf } from "../src/domain/evidence.ts";
import type { Actor, StoredEvent } from "../src/domain/events.ts";
import { INSURANCE } from "./packs.ts";

/**
 * The Phase 4 gate: a connector outage loses no write.
 *
 * Every case drives the same shape. Writes happen while the far side is
 * refusing, the log takes them regardless, and what is owed is recomputed from
 * the log rather than read from a queue. When the far side comes back, the
 * backlog goes over in order, exactly once.
 */

const ADMIN: Actor = { userId: "u-admin", roleId: "admin" };
const MAKER: Actor = { userId: "u-maker", roleId: "commercial" };
const OPS: Actor = { userId: "u-ops", roleId: "supervisor" };

const SPEC = {
  id: "core-banking",
  label: "Core banking",
  deliverTypes: ["onboarding.started", "onboarding.submitted", "onboarding.decided"],
};

/** A far side that refuses while `down`, and remembers what it took. */
class FakeSoR implements Connector {
  readonly id = SPEC.id;
  down = true;
  readonly taken: number[] = [];
  readonly seen: string[] = [];

  async send(delivery: Delivery, event: StoredEvent): Promise<void> {
    if (this.down) throw new Error("ECONNREFUSED core-banking");
    this.taken.push(delivery.seq);
    this.seen.push(event.type);
  }
}

function seeded(file?: string) {
  const service = file ? new Service(file) : new Service();
  service.publishPack(ADMIN, INSURANCE);
  service.createTenant(ADMIN, "t-1", "Acme", "insurance@1.0.0");
  service.registerConnector(ADMIN, "t-1", SPEC);
  return service;
}

function onboard(service: Service, applicationId: string) {
  service.startApplication(MAKER, "t-1", applicationId, "Ada Okafor");
  service.attachDocument(MAKER, "t-1", applicationId, {
    id: `${applicationId}-p`,
    kind: "passport",
    sha256: digestOf(applicationId),
    bytes: 8,
  });
  service.attachDocument(MAKER, "t-1", applicationId, {
    id: `${applicationId}-u`,
    kind: "utility_bill",
    sha256: digestOf(`${applicationId}u`),
    bytes: 8,
  });
  service.submitApplication(MAKER, "t-1", applicationId);
}

test("writes carry on while the connector is down, and none is lost", async () => {
  const service = seeded();
  const sor = new FakeSoR();
  const dispatcher = new Dispatcher(service, sor, OPS);

  onboard(service, "app-1");
  onboard(service, "app-2");

  // Four deliverable events: two starts and two submissions.
  assert.equal(dispatcher.pending("t-1").length, 4);

  const first = await dispatcher.drain("t-1");
  assert.deepEqual(first, { attempted: 1, delivered: 0, failed: 1 }, "it stops at the first failure");
  assert.deepEqual(sor.taken, []);

  // The business carries on during the outage.
  onboard(service, "app-3");
  assert.equal(dispatcher.pending("t-1").length, 6, "nothing owed was dropped, and new work is owed too");

  sor.down = false;
  const second = await dispatcher.drain("t-1");
  assert.equal(second.delivered, 6);
  assert.equal(second.failed, 0);
  assert.equal(dispatcher.pending("t-1").length, 0, "the backlog is clear");
  service.close();
});

test("the backlog goes over in the order it was written", async () => {
  const service = seeded();
  const sor = new FakeSoR();
  const dispatcher = new Dispatcher(service, sor, OPS);
  onboard(service, "app-1");
  onboard(service, "app-2");
  await dispatcher.drain("t-1");

  sor.down = false;
  await dispatcher.drain("t-1");

  assert.deepEqual(sor.taken, [...sor.taken].sort((a, b) => a - b), "sequence numbers rise");
  assert.deepEqual(sor.seen, [
    "onboarding.started",
    "onboarding.submitted",
    "onboarding.started",
    "onboarding.submitted",
  ]);
  service.close();
});

test("a delivered event is never delivered twice", async () => {
  const service = seeded();
  const sor = new FakeSoR();
  sor.down = false;
  const dispatcher = new Dispatcher(service, sor, OPS);

  onboard(service, "app-1");
  await dispatcher.drain("t-1");
  const afterFirst = [...sor.taken];

  await dispatcher.drain("t-1");
  await dispatcher.drain("t-1");

  assert.deepEqual(sor.taken, afterFirst, "draining again sends nothing");
  assert.equal(dispatcher.pending("t-1").length, 0);
  service.close();
});

test("a connector that keeps failing is called degraded", async () => {
  const service = seeded();
  const sor = new FakeSoR();
  const dispatcher = new Dispatcher(service, sor, OPS);
  onboard(service, "app-1");

  const key = connectorKey("t-1", SPEC.id);
  for (let i = 0; i < DEGRADE_AFTER - 1; i++) await dispatcher.drain("t-1");
  assert.equal(service.state.connectors[key]?.health, "healthy", "a blip is not an outage");

  await dispatcher.drain("t-1");
  assert.equal(service.state.connectors[key]?.health, "degraded");
  assert.equal(service.state.connectors[key]?.consecutiveFailures, DEGRADE_AFTER);
  assert.match(String(service.state.connectors[key]?.lastError), /ECONNREFUSED/);

  sor.down = false;
  await dispatcher.drain("t-1");
  assert.equal(service.state.connectors[key]?.health, "healthy", "one success clears it");
  service.close();
});

test("what is owed survives a restart, because it is read from the log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xplorer-"));
  const file = join(dir, "events.db");
  try {
    const first = seeded(file);
    const sor = new FakeSoR();
    onboard(first, "app-1");
    await new Dispatcher(first, sor, OPS).drain("t-1");
    const owedBefore = new Dispatcher(first, sor, OPS).pending("t-1").map((event) => event.seq);
    first.close();

    const second = new Service(file);
    const owedAfter = new Dispatcher(second, sor, OPS).pending("t-1").map((event) => event.seq);
    assert.deepEqual(owedAfter, owedBefore, "the outbox came back with the log");

    sor.down = false;
    const result = await new Dispatcher(second, sor, OPS).drain("t-1");
    assert.equal(result.delivered, owedBefore.length);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delivery outcomes replay byte for byte, like everything else", async () => {
  const service = seeded();
  const sor = new FakeSoR();
  const dispatcher = new Dispatcher(service, sor, OPS);
  onboard(service, "app-1");
  await dispatcher.drain("t-1");
  sor.down = false;
  await dispatcher.drain("t-1");

  assert.equal(canonical(service.state), canonical(service.replayed()));
  service.close();
});

test("reconciliation names what the far side is missing, and what it should not have", async () => {
  const service = seeded();
  const sor = new FakeSoR();
  sor.down = false;
  const dispatcher = new Dispatcher(service, sor, OPS);
  onboard(service, "app-1");
  await dispatcher.drain("t-1");

  const ours = [...sor.taken];
  // The far side lost one and holds one that never came from us.
  const theirs = [...ours.slice(1), 9999];
  const found = dispatcher.reconcileWith("t-1", theirs);

  assert.deepEqual(found.missing, [ours[0]]);
  assert.deepEqual(found.unknown, [9999]);
  assert.equal(found.agreed, ours.length - 1);
  service.close();
});

test("a connector is told only the types it registered for", async () => {
  const service = seeded();
  const sor = new FakeSoR();
  sor.down = false;
  const dispatcher = new Dispatcher(service, sor, OPS);
  onboard(service, "app-1");
  service.captureConsent(MAKER, "t-1", "c-1", ["email"], "form");
  await dispatcher.drain("t-1");

  assert.ok(!sor.seen.includes("consent.captured"), "consent is not core banking's business");
  assert.ok(!sor.seen.includes("onboarding.document_attached"));
  assert.deepEqual([...new Set(sor.seen)], ["onboarding.started", "onboarding.submitted"]);
  service.close();
});
