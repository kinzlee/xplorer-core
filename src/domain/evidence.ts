import { createHash } from "node:crypto";

/**
 * A document as the log holds it: what it is and what it was, never its bytes.
 *
 * The bytes live in object storage once. The log holds the digest, so an
 * approval can name exactly the document it was taken on, and a document
 * swapped afterwards stops matching the digest the decision cited. Copying the
 * bytes into the log instead would make the log grow without bound and would
 * put customer documents in the one place that is never deleted.
 */
export interface DocumentRef {
  readonly id: string;
  readonly kind: string;
  readonly sha256: string;
  readonly bytes: number;
}

export function digestOf(content: Uint8Array | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Whether `content` is still the document the log recorded. */
export function matchesDigest(ref: DocumentRef, content: Uint8Array | string): boolean {
  return digestOf(content) === ref.sha256;
}
