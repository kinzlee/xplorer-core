import { test } from "node:test";
import assert from "node:assert/strict";

import { Service } from "../src/app/service.ts";
import type { Actor } from "../src/domain/events.ts";

/**
 * One gate, and both outcomes on the record.
 *
 * The prototype spread consent capture, DND, preferences and failure alerts
 * over four screens. Here a send asks one question, and a message held back is
 * an event like any other: `notification-history` has to be able to show what
 * did not go out, and why.
 */

const ADMIN: Actor = { userId: "u-admin", roleId: "admin" };
const AGENT: Actor = { userId: "u-agent", roleId: "service" };

function seeded() {
  const service = new Service();
  service.createTenant(ADMIN, "t-1", "Acme", "insurance@1.0.0");
  return service;
}

function sentTypes(service: Service, customerId: string) {
  return service.store.readSubject("t-1", "customer", customerId).map((event) => event.type);
}

test("a marketing message needs consent on that channel", () => {
  const service = seeded();
  service.captureConsent(AGENT, "t-1", "c-1", ["email"], "signup form");

  service.notify(AGENT, "t-1", "c-1", "email", "offer", "marketing");
  service.notify(AGENT, "t-1", "c-1", "sms", "offer", "marketing");

  assert.deepEqual(sentTypes(service, "c-1"), [
    "consent.captured",
    "notification.sent",
    "notification.suppressed",
  ]);
  service.close();
});

test("a transactional message goes without marketing consent", () => {
  const service = seeded();
  service.captureConsent(AGENT, "t-1", "c-1", [], "none given");
  const event = service.notify(AGENT, "t-1", "c-1", "sms", "otp", "transactional");
  assert.equal(event.type, "notification.sent");
  service.close();
});

test("do-not-disturb stops even a transactional message", () => {
  const service = seeded();
  service.captureConsent(AGENT, "t-1", "c-1", ["sms"], "signup form");
  service.setDoNotDisturb(AGENT, "t-1", "c-1", true);

  const event = service.notify(AGENT, "t-1", "c-1", "sms", "otp", "transactional");
  assert.equal(event.type, "notification.suppressed");
  assert.deepEqual(event.payload, {
    channel: "sms",
    template: "otp",
    kind: "transactional",
    reason: { kind: "dnd" },
  });
  service.close();
});

test("withdrawing consent stops the next marketing message", () => {
  const service = seeded();
  service.captureConsent(AGENT, "t-1", "c-1", ["email"], "signup form");
  assert.equal(service.notify(AGENT, "t-1", "c-1", "email", "offer", "marketing").type, "notification.sent");

  service.withdrawConsent(AGENT, "t-1", "c-1");
  assert.equal(
    service.notify(AGENT, "t-1", "c-1", "email", "offer", "marketing").type,
    "notification.suppressed",
  );
  service.close();
});

test("a customer with no consent on file is not a customer who agreed", () => {
  const service = seeded();
  const event = service.notify(AGENT, "t-1", "c-unknown", "email", "offer", "marketing");
  assert.equal(event.type, "notification.suppressed");
  const payload = event.payload as Record<string, unknown>;
  assert.deepEqual(payload["reason"], { kind: "no_consent", channel: "email" });
  service.close();
});

test("a suppressed message is in the history, not missing from it", () => {
  const service = seeded();
  service.notify(AGENT, "t-1", "c-1", "sms", "offer", "marketing");
  const history = service.store.readSubject("t-1", "customer", "c-1");
  assert.equal(history.length, 1);
  assert.equal(history[0]?.actor.userId, "u-agent", "the record says who tried");
  service.close();
});
