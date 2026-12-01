import { test } from "node:test";
import assert from "node:assert/strict";

import { ROLES, ROLE_IDS, FEATURE_IDS, authorize, featuresFor, isRoleId } from "../src/domain/roles.ts";
import { Service, NotPermittedError, UnknownTenantError } from "../src/app/service.ts";
import type { Actor } from "../src/domain/events.ts";

const ADMIN: Actor = { userId: "u-admin", roleId: "admin" };

test("the matrix is the one the prototype carried", () => {
  // Ten from the prototype, plus `agent`: the prototype's AI acted without an
  // identity, which is what Phase 6 refuses.
  assert.equal(ROLE_IDS.length, 11);
  assert.deepEqual(featuresFor("agent"), ["ai"]);
  assert.equal(FEATURE_IDS.length, 17);
  // The two ends of the range, which the capability map reports.
  assert.equal(featuresFor("supervisor").length, 14);
  assert.deepEqual(featuresFor("customer"), ["portal"]);
});

test("every role reaches only features that exist", () => {
  for (const roleId of ROLE_IDS) {
    for (const feature of ROLES[roleId].features) {
      assert.ok(FEATURE_IDS.includes(feature), `${roleId} names a feature that does not exist: ${feature}`);
    }
  }
});

test("a role that lacks a feature is refused, and nothing is written", () => {
  const service = new Service();
  service.createTenant(ADMIN, "t-1", "Acme", "pack@1.0.0");

  const portalUser: Actor = { userId: "u-cust", roleId: "customer" };
  assert.ok(!authorize("customer", "tenant"));
  assert.throws(
    () => service.inviteUser(portalUser, "t-1", "u-9", "x@y.test", "service"),
    NotPermittedError,
  );

  // The refusal is not a silent no-op: the log holds only the tenant creation.
  assert.equal(service.store.read("t-1").length, 1);
  assert.equal(service.usersOf("t-1").length, 0);
  service.close();
});

test("a command against an unknown tenant is refused before it is logged", () => {
  const service = new Service();
  assert.throws(() => service.renameTenant(ADMIN, "t-missing", "New"), UnknownTenantError);
  assert.equal(service.store.read("t-missing").length, 0);
  service.close();
});

test("a role id from outside the matrix is refused", () => {
  const service = new Service();
  service.createTenant(ADMIN, "t-1", "Acme", "pack@1.0.0");
  assert.throws(() => service.inviteUser(ADMIN, "t-1", "u-1", "a@b.test", "root"), TypeError);
  assert.ok(!isRoleId("root"));
  service.close();
});

test("the actor and the role they wore are both on the event", () => {
  const service = new Service();
  const event = service.createTenant(ADMIN, "t-1", "Acme", "pack@1.0.0");
  assert.equal(event.actor.userId, "u-admin");
  assert.equal(event.actor.roleId, "admin");
  service.close();
});
