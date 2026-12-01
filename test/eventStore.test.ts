import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EventStore, hashEvent } from "../src/store/eventStore.ts";
import { GENESIS, type EventInput } from "../src/domain/events.ts";

const INPUT: EventInput = {
  tenantId: "t-1",
  actor: { userId: "u-1", roleId: "admin" },
  type: "tenant.created",
  subject: { kind: "tenant", id: "t-1" },
  payload: { name: "Acme" },
};

test("the first event of a tenant chains to genesis", () => {
  const store = new EventStore();
  const event = store.append(INPUT);
  assert.equal(event.seq, 1);
  assert.equal(event.prevHash, GENESIS);
  const { hash, ...body } = event;
  assert.equal(hash, hashEvent(body));
  store.close();
});

test("each tenant has its own sequence", () => {
  const store = new EventStore();
  store.append(INPUT);
  store.append(INPUT);
  const other = store.append({ ...INPUT, tenantId: "t-2" });
  assert.equal(other.seq, 1, "a second tenant starts at 1, not at 3");
  assert.equal(store.read("t-1").length, 2);
  assert.equal(store.read("t-2").length, 1);
  store.close();
});

test("an update is refused by the database, not by convention", () => {
  const dir = mkdtempSync(join(tmpdir(), "xplorer-"));
  const file = join(dir, "events.db");
  try {
    const store = new EventStore(file);
    store.append(INPUT);
    store.close();

    const raw = new DatabaseSync(file);
    assert.throws(
      () => raw.exec(`UPDATE events SET payload = '{"name":"Evil"}' WHERE seq = 1`),
      /append-only: update refused/,
    );
    assert.throws(() => raw.exec(`DELETE FROM events WHERE seq = 1`), /append-only: delete refused/);
    raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify finds a row that was changed with the triggers removed", () => {
  const dir = mkdtempSync(join(tmpdir(), "xplorer-"));
  const file = join(dir, "events.db");
  try {
    const store = new EventStore(file);
    store.append(INPUT);
    store.append({ ...INPUT, type: "tenant.renamed", payload: { name: "Acme Plc" } });
    store.append({ ...INPUT, type: "tenant.renamed", payload: { name: "Acme Group" } });
    assert.equal(store.verify("t-1"), null, "an untouched stream verifies");
    store.close();

    // Someone with file access drops the guard and edits history.
    const raw = new DatabaseSync(file);
    raw.exec("DROP TRIGGER events_no_update");
    raw.exec(`UPDATE events SET payload = '{"name":"Evil"}' WHERE seq = 2`);
    raw.close();

    const reopened = new EventStore(file);
    assert.equal(reopened.verify("t-1"), 2, "the changed event is named by its seq");
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify finds a removed row through the broken chain", () => {
  const dir = mkdtempSync(join(tmpdir(), "xplorer-"));
  const file = join(dir, "events.db");
  try {
    const store = new EventStore(file);
    store.append(INPUT);
    store.append({ ...INPUT, type: "tenant.renamed", payload: { name: "Two" } });
    store.append({ ...INPUT, type: "tenant.renamed", payload: { name: "Three" } });
    store.close();

    const raw = new DatabaseSync(file);
    raw.exec("DROP TRIGGER events_no_delete");
    raw.exec("DELETE FROM events WHERE seq = 2");
    raw.close();

    const reopened = new EventStore(file);
    assert.equal(reopened.verify("t-1"), 3, "the event after the hole no longer chains");
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a subject's own history reads back in order", () => {
  const store = new EventStore();
  store.append(INPUT);
  store.append({ ...INPUT, subject: { kind: "user", id: "u-9" }, type: "user.invited" });
  store.append({ ...INPUT, subject: { kind: "user", id: "u-9" }, type: "user.deactivated" });
  const history = store.readSubject("t-1", "user", "u-9");
  assert.deepEqual(
    history.map((event) => event.type),
    ["user.invited", "user.deactivated"],
  );
  store.close();
});
