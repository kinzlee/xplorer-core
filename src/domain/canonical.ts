/**
 * Deterministic JSON: the one spelling a value has.
 *
 * Two things depend on this being exact. The hash chain in the event store
 * hashes these bytes, so a value that serialised two ways would break the
 * chain for no reason. And the Phase 1 gate compares state built by applying
 * commands against state rebuilt from the log, byte for byte, which is only
 * meaningful if equal values always produce equal bytes.
 *
 * Object keys are sorted. `undefined` members are dropped, as `JSON.stringify`
 * drops them, so a key set once to `undefined` and a key never set are the
 * same value. Arrays keep their order, which is data, not spelling.
 */
export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json | undefined };

export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return scalar(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;

  const entries = Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, unknown] => entry[1] !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

/**
 * A scalar, refusing the ones JSON cannot carry back unchanged.
 *
 * `JSON.stringify` writes NaN and the infinities as `null`, so a round trip
 * would silently change the value. An event that holds one is a bug upstream,
 * and the store is the last place that can still say so.
 */
function scalar(value: unknown): string {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new TypeError(`canonical: ${String(value)} cannot be serialised`);
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  // A function, a bigint, a symbol or an undefined reaching here is a bug in
  // the caller: JSON would drop or refuse it, and the log would then hold a
  // value that cannot be read back as it was written.
  throw new TypeError(`canonical: ${typeof value} cannot be serialised`);
}
