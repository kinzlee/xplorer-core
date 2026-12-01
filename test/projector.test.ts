import { test } from "node:test";
import assert from "node:assert/strict";

import { Service } from "../src/app/service.ts";
import { userKey } from "../src/replay/projector.ts";
import type { Actor } from "../src/domain/events.ts";
import { INSURANCE, INSURANCE_NEXT } from "./packs.ts";

/**
 * What each event type does to the state, asserted against written-out values.
 *
 * The replay gate compares a forward state with a replayed one, and both run
 * through the same `apply`. That catches state changed outside the log, which
 * is what it is for, but a reducer that ignored an event type would break both
 * sides alike and still compare equal. These cases name the expected value
 * instead, so dropping a case fails here.
 */

const ADMIN: Actor = { userId: "u-admin", roleId: "admin" };

function seeded() {
  const service = new Service();
  service.publishPack(ADMIN, INSURANCE);
  service.publishPack(ADMIN, INSURANCE_NEXT);
  service.createTenant(ADMIN, "t-1", "Acme", "insurance@1.0.0");
  service.inviteUser(ADMIN, "t-1", "u-1", "ada@acme.test", "commercial");
  return service;
}

test("tenant.created puts the tenant in the state", () => {
  const service = seeded();
  const tenant = service.state.tenants["t-1"];
  assert.equal(tenant?.name, "Acme");
  assert.equal(tenant?.sectorPack, "insurance@1.0.0");
  service.close();
});

test("tenant.renamed changes the name and nothing else", () => {
  const service = seeded();
  service.renameTenant(ADMIN, "t-1", "Acme Plc");
  const tenant = service.state.tenants["t-1"];
  assert.equal(tenant?.name, "Acme Plc");
  assert.equal(tenant?.sectorPack, "insurance@1.0.0");
  service.close();
});

test("tenant.pack_pinned changes the pack and nothing else", () => {
  const service = seeded();
  service.pinSectorPack(ADMIN, "t-1", "insurance@1.1.0");
  const tenant = service.state.tenants["t-1"];
  assert.equal(tenant?.sectorPack, "insurance@1.1.0");
  assert.equal(tenant?.name, "Acme");
  service.close();
});

test("user.invited puts an active user under a tenant-scoped key", () => {
  const service = seeded();
  const user = service.state.users[userKey("t-1", "u-1")];
  assert.equal(user?.email, "ada@acme.test");
  assert.equal(user?.roleId, "commercial");
  assert.equal(user?.active, true);
  service.close();
});

test("user.role_changed changes the role", () => {
  const service = seeded();
  service.changeUserRole(ADMIN, "t-1", "u-1", "supervisor");
  assert.equal(service.state.users[userKey("t-1", "u-1")]?.roleId, "supervisor");
  service.close();
});

test("user.deactivated clears active and keeps the user", () => {
  const service = seeded();
  service.deactivateUser(ADMIN, "t-1", "u-1");
  const user = service.state.users[userKey("t-1", "u-1")];
  assert.equal(user?.active, false);
  assert.equal(user?.email, "ada@acme.test");
  service.close();
});

test("every command this service exposes changes the state it claims to", () => {
  // A guard against a command that logs an event no reducer reads: each one
  // below must move the canonical state, or it is a write that goes nowhere.
  const service = seeded();
  const moves: [string, () => void][] = [
    ["renameTenant", () => service.renameTenant(ADMIN, "t-1", "Renamed")],
    ["pinSectorPack", () => service.pinSectorPack(ADMIN, "t-1", "insurance@1.1.0")],
    ["changeUserRole", () => service.changeUserRole(ADMIN, "t-1", "u-1", "compliance")],
    ["deactivateUser", () => service.deactivateUser(ADMIN, "t-1", "u-1")],
    ["inviteUser", () => service.inviteUser(ADMIN, "t-1", "u-2", "b@acme.test", "service")],
  ];
  for (const [name, run] of moves) {
    const before = JSON.stringify(service.state);
    run();
    assert.notEqual(JSON.stringify(service.state), before, `${name} logged an event no reducer reads`);
  }
  service.close();
});
