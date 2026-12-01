/**
 * Delivery to a system of record, as events rather than as a queue.
 *
 * The obvious shape is an outbox table a dispatcher marks off. That table is a
 * second source of truth, and the failure it is meant to prevent -- a write
 * that reaches nobody -- is exactly what a table drifting from the log looks
 * like. So there is no outbox table here. Every attempt is an event, and what
 * is still owed is a reading: the events a connector must deliver, minus the
 * ones it has. A restore of the log restores the outbox with it.
 */

export interface ConnectorSpec {
  readonly id: string;
  readonly label: string;
  /** The event types this system of record is told about. */
  readonly deliverTypes: readonly string[];
}

/** Consecutive failures before a connector is called degraded. */
export const DEGRADE_AFTER = 3;

export type Health = "healthy" | "degraded";

export function healthOf(consecutiveFailures: number): Health {
  return consecutiveFailures >= DEGRADE_AFTER ? "degraded" : "healthy";
}

/** What a connector is told. The payload is the event, not a summary of it. */
export interface Delivery {
  readonly connectorId: string;
  readonly tenantId: string;
  readonly seq: number;
  readonly type: string;
  readonly subjectKind: string;
  readonly subjectId: string;
}

/**
 * What a reconciliation found.
 *
 * `missing` is owed and not acknowledged by the far side; `unknown` is
 * acknowledged there and not in the log, which is the more alarming of the
 * two: it means something reached the system of record by another road.
 */
export interface Reconciliation {
  readonly connectorId: string;
  readonly missing: readonly number[];
  readonly unknown: readonly number[];
  readonly agreed: number;
}

export function reconcile(
  connectorId: string,
  owed: readonly number[],
  acknowledged: readonly number[],
): Reconciliation {
  const theirs = new Set(acknowledged);
  const ours = new Set(owed);
  return {
    connectorId,
    missing: owed.filter((seq) => !theirs.has(seq)),
    unknown: acknowledged.filter((seq) => !ours.has(seq)),
    agreed: owed.filter((seq) => theirs.has(seq)).length,
  };
}
