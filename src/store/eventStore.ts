import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { canonical, type Json } from "../domain/canonical.ts";
import { GENESIS, type EventInput, type StoredEvent } from "../domain/events.ts";

const SCHEMA = readFileSync(fileURLToPath(new URL("./schema.sql", import.meta.url)), "utf8");

/** A clock, injectable so a test can decide what `recordedAt` says. */
export type Clock = () => Date;

interface Row {
  tenant_id: string;
  seq: number;
  recorded_at: string;
  actor_user_id: string;
  actor_role_id: string;
  type: string;
  subject_kind: string;
  subject_id: string;
  payload: string;
  prev_hash: string;
  hash: string;
}

/**
 * The hash of one event, over its canonical bytes and the one before it.
 *
 * Exported because the verifier and the tests recompute it: a hash only one
 * function can produce proves nothing.
 */
export function hashEvent(event: Omit<StoredEvent, "hash">): string {
  const body = canonical({
    tenantId: event.tenantId,
    seq: event.seq,
    recordedAt: event.recordedAt,
    actor: { userId: event.actor.userId, roleId: event.actor.roleId },
    type: event.type,
    subject: { kind: event.subject.kind, id: event.subject.id },
    payload: event.payload,
  });
  return createHash("sha256").update(event.prevHash).update(body).digest("hex");
}

export class EventStore {
  readonly #db: DatabaseSync;
  readonly #now: Clock;

  constructor(location = ":memory:", now: Clock = () => new Date()) {
    this.#db = new DatabaseSync(location);
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec(SCHEMA);
    this.#now = now;
  }

  /**
   * Append one event to its tenant's stream and return it as stored.
   *
   * The sequence and the hash are the store's to decide, never the caller's:
   * a caller that could choose its own position could overwrite history by
   * reusing one.
   */
  append(input: EventInput): StoredEvent {
    const previous = this.last(input.tenantId);
    const placed = {
      ...input,
      seq: (previous?.seq ?? 0) + 1,
      recordedAt: this.#now().toISOString(),
      prevHash: previous?.hash ?? GENESIS,
    };
    const event: StoredEvent = { ...placed, hash: hashEvent(placed) };

    this.#db
      .prepare(
        `INSERT INTO events (tenant_id, seq, recorded_at, actor_user_id, actor_role_id,
                             type, subject_kind, subject_id, payload, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.tenantId,
        event.seq,
        event.recordedAt,
        event.actor.userId,
        event.actor.roleId,
        event.type,
        event.subject.kind,
        event.subject.id,
        canonical(event.payload),
        event.prevHash,
        event.hash,
      );

    return event;
  }

  /** Every event of one tenant, in the order it was appended. */
  read(tenantId: string): readonly StoredEvent[] {
    const rows = this.#db
      .prepare(`SELECT * FROM events WHERE tenant_id = ? ORDER BY seq`)
      .all(tenantId) as unknown as Row[];
    return rows.map(fromRow);
  }

  /** The events about one subject, for a record's own history. */
  readSubject(tenantId: string, kind: string, id: string): readonly StoredEvent[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM events
         WHERE tenant_id = ? AND subject_kind = ? AND subject_id = ?
         ORDER BY seq`,
      )
      .all(tenantId, kind, id) as unknown as Row[];
    return rows.map(fromRow);
  }

  /** Every tenant that has a stream, in a stable order. */
  tenantIds(): readonly string[] {
    const rows = this.#db
      .prepare(`SELECT DISTINCT tenant_id FROM events ORDER BY tenant_id`)
      .all() as unknown as { tenant_id: string }[];
    return rows.map((row) => row.tenant_id);
  }

  last(tenantId: string): StoredEvent | null {
    const row = this.#db
      .prepare(`SELECT * FROM events WHERE tenant_id = ? ORDER BY seq DESC LIMIT 1`)
      .get(tenantId) as unknown as Row | undefined;
    return row ? fromRow(row) : null;
  }

  /**
   * Recompute the chain and report the first event that does not agree.
   *
   * `null` means the stream is whole. A number is the `seq` of the event whose
   * stored hash is not the hash of its own bytes, or whose `prevHash` does not
   * name the event before it: a row that was changed or removed under the
   * triggers, in the file, or in a restored backup.
   */
  verify(tenantId: string): number | null {
    let expected = GENESIS;
    for (const event of this.read(tenantId)) {
      const { hash, ...rest } = event;
      if (event.prevHash !== expected || hashEvent(rest) !== hash) return event.seq;
      expected = hash;
    }
    return null;
  }

  close(): void {
    this.#db.close();
  }
}

function fromRow(row: Row): StoredEvent {
  return {
    tenantId: row.tenant_id,
    seq: row.seq,
    recordedAt: row.recorded_at,
    actor: { userId: row.actor_user_id, roleId: row.actor_role_id as StoredEvent["actor"]["roleId"] },
    type: row.type,
    subject: { kind: row.subject_kind, id: row.subject_id },
    payload: JSON.parse(row.payload) as Json,
    prevHash: row.prev_hash,
    hash: row.hash,
  };
}
