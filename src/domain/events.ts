import type { Json } from "./canonical.ts";
import type { RoleId } from "./roles.ts";

/** Who acted. Both halves are needed: the person, and the hat they wore. */
export interface Actor {
  readonly userId: string;
  readonly roleId: RoleId;
}

/** What the event is about: a customer, a case, a tenant, an approval. */
export interface Subject {
  readonly kind: string;
  readonly id: string;
}

/** An event as a caller hands it over, before the store places it. */
export interface EventInput {
  readonly tenantId: string;
  readonly actor: Actor;
  readonly type: string;
  readonly subject: Subject;
  readonly payload: Json;
}

/**
 * An event as the log holds it.
 *
 * `seq` counts within one tenant, so two tenants never share a position and a
 * tenant's stream can be read without reading anyone else's. `prevHash` is the
 * hash of the event before it in that same tenant's stream, `GENESIS` for the
 * first, which is what makes a removed or edited row detectable rather than
 * merely forbidden.
 */
export interface StoredEvent extends EventInput {
  readonly seq: number;
  readonly recordedAt: string;
  readonly prevHash: string;
  readonly hash: string;
}

export const GENESIS = "0".repeat(64);
