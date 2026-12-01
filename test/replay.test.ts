import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Service } from "../src/app/service.ts";
import { canonical } from "../src/domain/canonical.ts";
import { replay } from "../src/replay/projector.ts";
import { registry, type Area } from "../src/domain/area.ts";
import { onboarding } from "../src/areas/onboarding.ts";
import { ROLE_IDS } from "../src/domain/roles.ts";
import type { Actor } from "../src/domain/events.ts";
import { INSURANCE, INSURANCE_NEXT, BANKING } from "./packs.ts";

/**
 * The Phase 1 gate: a write is logged, and replays byte for byte.
 *
 * Each case builds a state twice. Once forward, by running commands, which is
 * how the service answers a request. Once by folding the log from empty, which
 * is how it would come back after a restart, a restore, or an audit. The two
 * are compared as canonical bytes rather than with a deep equal, so a
 * difference in key order or in a dropped `undefined` fails too.
 */

const ADMIN: Actor = { userId: "u-admin", roleId: "admin" };

test("a tenant and its users replay byte for byte", () => {
  const service = new Service();
  service.publishPack(ADMIN, INSURANCE);
  service.publishPack(ADMIN, INSURANCE_NEXT);
  service.createTenant(ADMIN, "t-acme", "Acme Insurance", "insurance@1.0.0");
  service.inviteUser(ADMIN, "t-acme", "u-1", "ada@acme.test", "commercial");
  service.inviteUser(ADMIN, "t-acme", "u-2", "bola@acme.test", "service");
  service.changeUserRole(ADMIN, "t-acme", "u-2", "supervisor");
  service.deactivateUser(ADMIN, "t-acme", "u-1");
  service.renameTenant(ADMIN, "t-acme", "Acme Insurance Plc");
  service.pinSectorPack(ADMIN, "t-acme", "insurance@1.1.0");

  assert.equal(canonical(service.state), canonical(service.replayed()));
  service.close();
});

test("two tenants stay separate through a replay", () => {
  const service = new Service();
  service.createTenant(ADMIN, "t-a", "Tenant A", "banking@2.0.0");
  service.createTenant(ADMIN, "t-b", "Tenant B", "insurance@1.0.0");
  service.inviteUser(ADMIN, "t-a", "u-1", "a@a.test", "commercial");
  service.inviteUser(ADMIN, "t-b", "u-1", "b@b.test", "compliance");

  const replayed = service.replayed();
  assert.equal(canonical(service.state), canonical(replayed));
  // The same user id in two tenants is two users, not one overwriting the other.
  assert.equal(service.usersOf("t-a").length, 1);
  assert.equal(service.usersOf("t-b").length, 1);
  assert.equal(replayed.users["t-a/u-1"]?.email, "a@a.test");
  assert.equal(replayed.users["t-b/u-1"]?.email, "b@b.test");
  service.close();
});

test("the state survives a close and reopen, from the log alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "xplorer-"));
  const file = join(dir, "events.db");
  try {
    const first = new Service(file);
    first.createTenant(ADMIN, "t-acme", "Acme", "insurance@1.0.0");
    first.inviteUser(ADMIN, "t-acme", "u-1", "ada@acme.test", "commercial");
    const before = canonical(first.state);
    first.close();

    const second = new Service(file);
    assert.equal(canonical(second.state), before);
    assert.equal(canonical(second.replayed()), before);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("any order of commands replays to the same bytes", () => {
  // A deterministic shuffle, so a failure is reproducible from the seed alone.
  const seeds = [1, 7, 42, 99, 1234, 20261201];
  for (const seed of seeds) {
    const service = new Service();
    let random = seed;
    const next = (bound: number) => {
      random = (random * 1103515245 + 12345) % 2147483648;
      return random % bound;
    };

    service.publishPack(ADMIN, INSURANCE);
    service.publishPack(ADMIN, INSURANCE_NEXT);
    service.publishPack(ADMIN, BANKING);
    const packs = ["insurance@1.0.0", "insurance@1.1.0", "banking@2.0.0"];
    service.createTenant(ADMIN, "t-1", "One", "insurance@1.0.0");
    service.createTenant(ADMIN, "t-2", "Two", "insurance@1.0.0");
    const users: { tenantId: string; userId: string }[] = [];

    for (let i = 0; i < 60; i++) {
      const tenantId = next(2) === 0 ? "t-1" : "t-2";
      const pick = next(5);
      if (pick === 0 || users.length === 0) {
        const userId = `u-${i}`;
        service.inviteUser(ADMIN, tenantId, userId, `${userId}@x.test`, "service");
        users.push({ tenantId, userId });
      } else {
        const target = users[next(users.length)]!;
        if (pick === 1) {
          service.changeUserRole(ADMIN, target.tenantId, target.userId, ROLE_IDS[next(ROLE_IDS.length)]!);
        } else if (pick === 2) {
          service.deactivateUser(ADMIN, target.tenantId, target.userId);
        } else if (pick === 3) {
          service.renameTenant(ADMIN, tenantId, `Name ${i}`);
        } else {
          service.pinSectorPack(ADMIN, tenantId, packs[next(packs.length)]!);
        }
      }
    }

    assert.equal(
      canonical(service.state),
      canonical(service.replayed()),
      `forward and replayed state differ for seed ${seed}`,
    );
    service.close();
  }
});

test("replaying a prefix of the log gives the state at that point", () => {
  const service = new Service();
  service.createTenant(ADMIN, "t-acme", "Acme", "insurance@1.0.0");
  service.inviteUser(ADMIN, "t-acme", "u-1", "ada@acme.test", "commercial");
  const afterTwo = canonical(service.replayed());

  service.changeUserRole(ADMIN, "t-acme", "u-1", "supervisor");
  const log = service.store.read("t-acme");

  // The service registers onboarding itself, so a replay compared against it
  // folds through the same areas.
  const areas = registry(onboarding as Area<never>);
  assert.equal(canonical(replay(log.slice(0, 2), areas)), afterTwo);
  assert.notEqual(canonical(replay(log, areas)), afterTwo);
  service.close();
});
