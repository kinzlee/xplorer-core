import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Service, PolicyRefusedError, NotPermittedError } from "../src/app/service.ts";
import { reconstructApproval } from "../src/replay/approvalRecord.ts";
import { digestOf, matchesDigest } from "../src/domain/evidence.ts";
import { canonical } from "../src/domain/canonical.ts";
import type { Actor } from "../src/domain/events.ts";
import type { DocumentRef } from "../src/domain/evidence.ts";
import { INSURANCE } from "./packs.ts";

/**
 * The Phase 2 gate: an approval reconstructs from the log alone.
 *
 * Every case below rebuilds the decision with `reconstructApproval` over the
 * events about one application, never over the projection, and asks it the
 * questions an audit asks.
 */

const ADMIN: Actor = { userId: "u-admin", roleId: "admin" };
const MAKER: Actor = { userId: "u-maker", roleId: "commercial" };
const CHECKER: Actor = { userId: "u-checker", roleId: "compliance" };
// Activation is onboarding work, and `admin` does not reach onboarding in the
// matrix: a supervisor does. The role model refuses the shortcut.
const SUPERVISOR: Actor = { userId: "u-sup", roleId: "supervisor" };

const PASSPORT = "passport-scan-bytes";
const UTILITY = "utility-bill-bytes";

function docRef(id: string, kind: string, content: string): DocumentRef {
  return { id, kind, sha256: digestOf(content), bytes: content.length };
}

function seeded(file?: string) {
  const service = file ? new Service(file) : new Service();
  service.publishPack(ADMIN, INSURANCE);
  service.createTenant(ADMIN, "t-1", "Acme", "insurance@1.0.0");
  service.startApplication(MAKER, "t-1", "app-1", "Ada Okafor");
  service.attachDocument(MAKER, "t-1", "app-1", docRef("d-1", "passport", PASSPORT));
  service.attachDocument(MAKER, "t-1", "app-1", docRef("d-2", "utility_bill", UTILITY));
  return service;
}

function recordOf(service: Service, applicationId = "app-1") {
  return reconstructApproval(service.store.readSubject("t-1", "application", applicationId));
}

test("a full approval reconstructs from the events about it", () => {
  const service = seeded();
  service.submitApplication(MAKER, "t-1", "app-1");
  service.decide(CHECKER, "t-1", "app-1", "approved", "Documents match the applicant");
  service.activate(SUPERVISOR, "t-1", "app-1");

  const record = recordOf(service);
  assert.ok(record);
  assert.equal(record.customerName, "Ada Okafor");
  assert.equal(record.submittedBy, "u-maker");
  assert.equal(record.decidedBy, "u-checker");
  assert.equal(record.decidedRole, "compliance");
  assert.equal(record.decision, "approved");
  assert.equal(record.reason, "Documents match the applicant");
  assert.equal(record.policyId, "insurance@1.0.0");
  assert.equal(record.makerCheckerHeld, true);
  assert.deepEqual(record.evidence.map((doc) => doc.id), ["d-1", "d-2"]);
  assert.ok(record.decidedAt && record.submittedAt && record.activatedAt);
  service.close();
});

test("the reconstruction agrees with the projection, and needs none of it", () => {
  const service = seeded();
  service.submitApplication(MAKER, "t-1", "app-1");
  service.decide(CHECKER, "t-1", "app-1", "approved", "ok");

  const application = service.applicationOf("t-1", "app-1");
  const record = recordOf(service);
  assert.ok(application && record);
  assert.equal(record.decidedBy, application.decidedBy);
  assert.equal(record.decidedAt, application.decidedAt);
  assert.equal(record.decision, application.decision);
  assert.equal(record.policyId, application.decidedUnder);
  assert.equal(canonical(record.evidence), canonical(application.documents));
  service.close();
});

test("the record survives a restart, built from the file alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "xplorer-"));
  const file = join(dir, "events.db");
  try {
    const first = seeded(file);
    first.submitApplication(MAKER, "t-1", "app-1");
    first.decide(CHECKER, "t-1", "app-1", "approved", "ok");
    const before = canonical(recordOf(first));
    first.close();

    const second = new Service(file);
    assert.equal(canonical(recordOf(second)), before);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maker-checker is refused, and the attempt is in the record", () => {
  const service = seeded();
  service.submitApplication(MAKER, "t-1", "app-1");

  // The maker holds a role that may decide, and still may not decide this one.
  const makerAsChecker: Actor = { userId: "u-maker", roleId: "compliance" };
  assert.throws(
    () => service.decide(makerAsChecker, "t-1", "app-1", "approved", "mine"),
    PolicyRefusedError,
  );

  const record = recordOf(service);
  assert.ok(record);
  assert.equal(record.decision, null, "the refusal decided nothing");
  assert.equal(record.refusedAttempts.length, 1);
  assert.equal(record.refusedAttempts[0]?.by, "u-maker");
  assert.deepEqual(record.refusedAttempts[0]?.refusal, { kind: "maker_may_not_check", userId: "u-maker" });

  // And it can still be decided properly afterwards.
  service.decide(CHECKER, "t-1", "app-1", "approved", "checked by another");
  const after = recordOf(service);
  assert.equal(after?.decision, "approved");
  assert.equal(after?.refusedAttempts.length, 1, "the refusal stays in the record");
  assert.equal(after?.makerCheckerHeld, true);
  service.close();
});

test("a role that cannot reach approvals writes nothing at all", () => {
  const service = seeded();
  service.submitApplication(MAKER, "t-1", "app-1");
  const before = service.store.readSubject("t-1", "application", "app-1").length;

  const portal: Actor = { userId: "u-cust", roleId: "customer" };
  assert.throws(() => service.decide(portal, "t-1", "app-1", "approved", "please"), NotPermittedError);

  assert.equal(
    service.store.readSubject("t-1", "application", "app-1").length,
    before,
    "a feature-level denial leaves no trace; only a policy refusal is logged",
  );
  service.close();
});

test("a missing document kind is refused by the policy", () => {
  const service = new Service();
  service.publishPack(ADMIN, INSURANCE);
  service.createTenant(ADMIN, "t-1", "Acme", "insurance@1.0.0");
  service.startApplication(MAKER, "t-1", "app-2", "Bola Eze");
  service.attachDocument(MAKER, "t-1", "app-2", docRef("d-9", "passport", PASSPORT));
  service.submitApplication(MAKER, "t-1", "app-2");

  assert.throws(() => service.decide(CHECKER, "t-1", "app-2", "approved", "ok"), PolicyRefusedError);
  const record = reconstructApproval(service.store.readSubject("t-1", "application", "app-2"));
  assert.deepEqual(record?.refusedAttempts[0]?.refusal, {
    kind: "missing_documents",
    missing: ["utility_bill"],
  });
  service.close();
});

test("a decided application cannot be decided again", () => {
  const service = seeded();
  service.submitApplication(MAKER, "t-1", "app-1");
  service.decide(CHECKER, "t-1", "app-1", "rejected", "address unreadable");

  assert.throws(
    () => service.decide(SUPERVISOR, "t-1", "app-1", "approved", "overriding"),
    PolicyRefusedError,
  );

  const record = recordOf(service);
  assert.equal(record?.decision, "rejected", "the first decision stands");
  assert.equal(record?.decidedBy, "u-checker");
  service.close();
});

test("evidence is what the decider could see, not what arrived later", () => {
  const service = seeded();
  service.submitApplication(MAKER, "t-1", "app-1");
  service.decide(CHECKER, "t-1", "app-1", "approved", "ok");

  // A document attached after the decision, straight into the log.
  service.store.append({
    tenantId: "t-1",
    actor: MAKER,
    type: "onboarding.document_attached",
    subject: { kind: "application", id: "app-1" },
    payload: { document: { ...docRef("d-late", "bank_statement", "late-bytes") } },
  });

  const record = recordOf(service);
  assert.deepEqual(record?.evidence.map((doc) => doc.id), ["d-1", "d-2"]);
  assert.deepEqual(record?.evidenceAddedAfter.map((doc) => doc.id), ["d-late"]);
  service.close();
});

test("the evidence a record cites can be checked against the bytes", () => {
  const service = seeded();
  service.submitApplication(MAKER, "t-1", "app-1");
  service.decide(CHECKER, "t-1", "app-1", "approved", "ok");

  const record = recordOf(service);
  const passport = record?.evidence.find((doc) => doc.id === "d-1");
  assert.ok(passport);
  assert.ok(matchesDigest(passport, PASSPORT), "the stored document still matches");
  assert.ok(!matchesDigest(passport, "passport-scan-bytes-EDITED"), "a swapped document does not");
  service.close();
});
