import type { StoredEvent } from "./events.ts";
import type { FeatureId } from "./roles.ts";

/**
 * A business area, as a plug-in rather than a branch in the core.
 *
 * The shell -- the store, the reducer, the service, the role matrix -- is
 * finished work, and adding customers or cases should not reopen it. So an
 * area declares the event types it reads and folds them into its own state,
 * and the core holds that state by area id without knowing what is in it.
 *
 * `id` is a feature of the role matrix, not a free name: an area nobody can be
 * granted is an area nobody can reach, and the authorisation for its commands
 * is then the same check every other command makes.
 */
export interface Area<S = unknown> {
  readonly id: FeatureId;
  readonly initial: S;
  /** The event types this area folds. Anything else is not its business. */
  readonly handles: readonly string[];
  apply(state: S, event: StoredEvent): S;
}

export type AreaRegistry = Readonly<Record<string, Area<never>>>;

/** Index the registry by event type, so a fold is a lookup rather than a scan. */
export function areasByType(areas: AreaRegistry): ReadonlyMap<string, readonly string[]> {
  const index = new Map<string, string[]>();
  for (const [id, area] of Object.entries(areas)) {
    for (const type of area.handles) {
      const held = index.get(type);
      if (held) held.push(id);
      else index.set(type, [id]);
    }
  }
  return index;
}

/** Build a registry, refusing two areas that claim the same id. */
export function registry(...areas: readonly Area<never>[]): AreaRegistry {
  const built: Record<string, Area<never>> = {};
  for (const area of areas) {
    if (built[area.id]) throw new Error(`two areas claim ${area.id}`);
    built[area.id] = area;
  }
  return built;
}
