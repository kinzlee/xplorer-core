import type { Service } from "./service.ts";
import { connectorKey } from "../replay/projector.ts";
import { reconcile, type Delivery, type Reconciliation } from "../domain/connector.ts";
import type { Actor, StoredEvent } from "../domain/events.ts";

/** What a connector implementation has to provide. Throwing means not delivered. */
export interface Connector {
  readonly id: string;
  send(delivery: Delivery, event: StoredEvent): Promise<void>;
}

export interface DrainResult {
  readonly attempted: number;
  readonly delivered: number;
  readonly failed: number;
}

/**
 * Hands owed events to a connector, oldest first, and records both outcomes.
 *
 * Nothing here can lose a write, because nothing here is what holds the write:
 * the event is already in the log before a dispatcher exists, and what is owed
 * is recomputed from the log on every drain. A dispatcher that crashes mid-run
 * loses at most the acknowledgement of one delivery, which the next drain
 * retries. That is at-least-once, and the far side is expected to be
 * idempotent on `seq`, which is why `seq` is in every delivery.
 */
export class Dispatcher {
  readonly #service: Service;
  readonly #connector: Connector;
  readonly #actor: Actor;

  constructor(service: Service, connector: Connector, actor: Actor) {
    this.#service = service;
    this.#connector = connector;
    this.#actor = actor;
  }

  /**
   * The events this connector owes, oldest first.
   *
   * A reading of the log, not a queue: the types the connector registered for,
   * minus what it has delivered. Delivery events are never themselves owed,
   * which would otherwise be a loop.
   */
  pending(tenantId: string): readonly StoredEvent[] {
    const run = this.#service.state.connectors[connectorKey(tenantId, this.#connector.id)];
    if (!run) return [];
    const delivered = new Set(run.delivered);
    return this.#service.store
      .read(tenantId)
      .filter((event) => run.spec.deliverTypes.includes(event.type) && !delivered.has(event.seq));
  }

  /**
   * Try every owed event once, in order, and stop at the first failure.
   *
   * Stopping matters: a system of record that takes events in order would be
   * handed a gap if the dispatcher carried on past a failure, and a gap is
   * harder to find than a backlog.
   */
  async drain(tenantId: string, limit = Number.POSITIVE_INFINITY): Promise<DrainResult> {
    let attempted = 0;
    let delivered = 0;
    let failed = 0;

    for (const event of this.pending(tenantId)) {
      if (attempted >= limit) break;
      attempted += 1;
      const delivery: Delivery = {
        connectorId: this.#connector.id,
        tenantId,
        seq: event.seq,
        type: event.type,
        subjectKind: event.subject.kind,
        subjectId: event.subject.id,
      };
      try {
        await this.#connector.send(delivery, event);
        this.#service.recordDelivery(this.#actor, tenantId, this.#connector.id, event.seq, null);
        delivered += 1;
      } catch (error) {
        const says = error instanceof Error ? error.message : String(error);
        this.#service.recordDelivery(this.#actor, tenantId, this.#connector.id, event.seq, says);
        failed += 1;
        break;
      }
    }

    return { attempted, delivered, failed };
  }

  /** What the log says is delivered, against what the far side says it holds. */
  reconcileWith(tenantId: string, acknowledged: readonly number[]): Reconciliation {
    const run = this.#service.state.connectors[connectorKey(tenantId, this.#connector.id)];
    return reconcile(this.#connector.id, run ? [...run.delivered] : [], acknowledged);
  }
}
