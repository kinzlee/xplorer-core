import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { Service, PolicyRefusedError, InvalidPackError, UnpinnedTenantError } from "../src/app/service.ts";
import { reconstructApproval } from "../src/replay/approvalRecord.ts";
import { validatePack, diffPacks, packRef } from "../src/domain/sectorPack.ts";
import { digestOf } from "../src/domain/evidence.ts";
import { canonical } from "../src/domain/canonical.ts";
import type { Actor } from "../src/domain/events.ts";
import { INSURANCE, BANKING, INSURANCE_NEXT } from "./packs.ts";

/**
 * The Phase 3 gate: a second tenant runs on a different pack, no code change.
 *
 * The first test below runs the same commands against two tenants pinned to
 * different packs and shows the outcomes differ. The last one checks the other
 * half of the claim, that nothing in `src/` branches on a tenant or a pack by
 * name: a gate that only showed different behaviour would pass just as well if
 * the difference were hard-coded.
 */

const ADMIN: Actor = { userId: "u-admin", roleId: "admin" };
const MAKER: Actor = { userId: "u-maker", roleId: "commercial" };
const COMPLIANCE: Actor = { userId: "u-comp", roleId: "compliance" };
const SUPERVISOR: Actor = { userId: "u-sup", roleId: "supervisor" };

function doc(id: string, kind: string) {
  return { id, kind, sha256: digestOf(`${id}-bytes`), bytes: 8 };
}

/** The identical sequence, run against whichever tenant is handed in. */
function runOnboarding(service: Service, tenantId: string, applicationId: string) {
  service.startApplication(MAKER, tenantId, applicationId, "Ada Okafor");
  service.attachDocument(MAKER, tenantId, applicationId, doc(`${applicationId}-a`, "passport"));
  service.attachDocument(MAKER, tenantId, applicationId, doc(`${applicationId}-b`, "utility_bill"));
  service.submitApplication(MAKER, tenantId, applicationId);
}

function twoTenants() {
  const service = new Service();
  service.publishPack(ADMIN, INSURANCE);
  service.publishPack(ADMIN, BANKING);
  service.createTenant(ADMIN, "t-ins", "Acme Insurance", "insurance@1.0.0");
  service.createTenant(ADMIN, "t-bank", "Zenith Retail", "banking@2.0.0");
  return service;
}

test("the same commands give different outcomes under different packs", () => {
  const service = twoTenants();
  runOnboarding(service, "t-ins", "app-i");
  runOnboarding(service, "t-bank", "app-b");

  // Insurance wants a passport and a utility bill: both are attached, so a
  // compliance officer may approve.
  service.decide(COMPLIANCE, "t-ins", "app-i", "approved", "documents complete");
  assert.equal(service.applicationOf("t-ins", "app-i")?.state, "approved");

  // Banking wants a BVN too, and only a supervisor decides. Both differences
  // come from the pack, and both bite.
  assert.throws(
    () => service.decide(COMPLIANCE, "t-bank", "app-b", "approved", "same documents"),
    PolicyRefusedError,
    "compliance does not decide under the banking pack",
  );
  assert.throws(
    () => service.decide(SUPERVISOR, "t-bank", "app-b", "approved", "same documents"),
    PolicyRefusedError,
    "the BVN the banking pack requires is not attached",
  );

  // Documents attach to a draft, so the banking tenant does not bolt the BVN
  // onto a submitted application: it raises one that carries it from the
  // start. Which is what the pack is telling the front office to collect.
  service.startApplication(MAKER, "t-bank", "app-b2", "Ada Okafor");
  service.attachDocument(MAKER, "t-bank", "app-b2", doc("b2-a", "passport"));
  service.attachDocument(MAKER, "t-bank", "app-b2", doc("b2-b", "utility_bill"));
  service.attachDocument(MAKER, "t-bank", "app-b2", doc("b2-c", "bvn"));
  service.submitApplication(MAKER, "t-bank", "app-b2");
  service.decide(SUPERVISOR, "t-bank", "app-b2", "approved", "bvn received");

  assert.equal(service.applicationOf("t-bank", "app-b2")?.state, "approved");
  assert.equal(service.applicationOf("t-bank", "app-b")?.state, "submitted", "the first one is still waiting");
  service.close();
});

test("a document cannot be added to an application already submitted", () => {
  const service = twoTenants();
  runOnboarding(service, "t-ins", "app-i");
  assert.throws(
    () => service.attachDocument(MAKER, "t-ins", "app-i", doc("late", "bvn")),
    /documents attach to a draft/,
  );
  service.close();
});

test("each approval names the pack version it was taken under", () => {
  const service = twoTenants();
  runOnboarding(service, "t-ins", "app-i");
  service.decide(COMPLIANCE, "t-ins", "app-i", "approved", "ok");

  const record = reconstructApproval(service.store.readSubject("t-ins", "application", "app-i"));
  assert.equal(record?.policyId, "insurance@1.0.0");
  service.close();
});

test("pinning a new pack version does not change a past decision", () => {
  const service = twoTenants();
  service.publishPack(ADMIN, INSURANCE_NEXT);
  runOnboarding(service, "t-ins", "app-i");
  service.decide(COMPLIANCE, "t-ins", "app-i", "approved", "ok");

  const before = canonical(reconstructApproval(service.store.readSubject("t-ins", "application", "app-i")));
  service.pinSectorPack(ADMIN, "t-ins", "insurance@1.1.0");
  const after = canonical(reconstructApproval(service.store.readSubject("t-ins", "application", "app-i")));

  assert.equal(after, before, "a decision is read under the pack it was taken under");
  service.close();
});

test("a new version changes the next decision, not the last one", () => {
  const service = twoTenants();
  service.publishPack(ADMIN, INSURANCE_NEXT);
  service.pinSectorPack(ADMIN, "t-ins", "insurance@1.1.0");

  // 1.1.0 asks only for a passport.
  service.startApplication(MAKER, "t-ins", "app-2", "Bola Eze");
  service.attachDocument(MAKER, "t-ins", "app-2", doc("d-p", "passport"));
  service.submitApplication(MAKER, "t-ins", "app-2");
  service.decide(COMPLIANCE, "t-ins", "app-2", "approved", "passport only, per 1.1.0");

  const record = reconstructApproval(service.store.readSubject("t-ins", "application", "app-2"));
  assert.equal(record?.policyId, "insurance@1.1.0");
  service.close();
});

test("a pack that does not validate never reaches the log", () => {
  const service = new Service();
  const broken = {
    id: "Bad Name",
    version: "1.0",
    label: "",
    approval: { deciderRoles: ["wizard"], makerMayCheck: "yes", requiredDocumentKinds: ["a", "a"] },
    consentDefaults: { channels: ["pigeon"], basis: "" },
  };
  assert.throws(() => service.publishPack(ADMIN, broken as never), InvalidPackError);
  assert.equal(service.store.read("Bad Name").length, 0);

  const problems = validatePack(broken);
  assert.ok(problems.length >= 7, `every problem is reported at once, got ${problems.length}`);
  assert.ok(problems.some((p) => p.at === "approval.deciderRoles"));
  assert.ok(problems.some((p) => p.at === "consentDefaults.channels"));
  service.close();
});

test("a tenant cannot pin a version nobody published", () => {
  const service = new Service();
  service.publishPack(ADMIN, INSURANCE);
  service.createTenant(ADMIN, "t-1", "Acme", "insurance@1.0.0");
  assert.throws(() => service.pinSectorPack(ADMIN, "t-1", "insurance@9.9.9"), UnpinnedTenantError);
  service.close();
});

test("a published version is never overwritten", () => {
  const service = new Service();
  service.publishPack(ADMIN, INSURANCE);
  service.createTenant(ADMIN, "t-1", "Acme", "insurance@1.0.0");

  assert.throws(() => service.publishPack(ADMIN, { ...INSURANCE, label: "Edited" }), /already published/);
  assert.equal(
    service.packOf("t-1")?.label,
    INSURANCE.label,
    "the version a tenant decided under keeps its content",
  );
  service.close();
});

test("a diff names what changed between two versions", () => {
  const changes = diffPacks(INSURANCE, INSURANCE_NEXT);
  const fields = changes.map((change) => change.at);
  assert.deepEqual(fields, ["label", "approval.requiredDocumentKinds"]);
  assert.equal(packRef(INSURANCE_NEXT), "insurance@1.1.0");
  assert.deepEqual(diffPacks(INSURANCE, INSURANCE), []);
});

test("nothing in src branches on a tenant or a pack by name", () => {
  // The other half of the gate. Different behaviour proves little if the
  // difference is written into the code: this walks every source file and
  // fails on a literal that names one of the packs or tenants the tests use.
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts")) {
        const source = readFileSync(path, "utf8");
        for (const needle of ["insurance", "banking", "t-ins", "t-bank", "onboarding.kyc"]) {
          if (source.includes(`"${needle}`) || source.includes(`'${needle}`)) {
            offenders.push(`${entry.name} names ${needle}`);
          }
        }
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, [], "a sector or tenant name in src/ is behaviour that is not config");
});
