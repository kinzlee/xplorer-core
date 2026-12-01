/**
 * The one gate a send passes through.
 *
 * The prototype had consent capture, DND status, preferences and failure
 * alerts as four separate screens, which is four places a send could skip.
 * Here there is one decision and every channel send asks it, so a send that
 * should not have happened cannot happen quietly.
 */
export type Channel = "email" | "sms" | "voice" | "whatsapp";

export const CHANNELS: readonly Channel[] = ["email", "sms", "voice", "whatsapp"];

export function isChannel(value: string): value is Channel {
  return (CHANNELS as readonly string[]).includes(value);
}

export interface ConsentState {
  /** The channels the customer has agreed to, by the basis recorded. */
  readonly channels: readonly Channel[];
  readonly basis: string;
  /** Do-not-disturb overrides consent while it is on. */
  readonly dnd: boolean;
}

export const NO_CONSENT: ConsentState = { channels: [], basis: "none", dnd: false };

export type SendRefusal =
  | { readonly kind: "no_consent"; readonly channel: Channel }
  | { readonly kind: "dnd" };

/**
 * Whether a message may go out on `channel`, and why not when it may not.
 *
 * A service message that must reach the customer whatever their marketing
 * preferences is `transactional`: it still refuses under DND, because DND is
 * the customer asking for silence, not a marketing preference.
 */
export function checkSend(
  consent: ConsentState,
  channel: Channel,
  kind: "transactional" | "marketing",
): SendRefusal | null {
  if (consent.dnd) return { kind: "dnd" };
  if (kind === "transactional") return null;
  if (!consent.channels.includes(channel)) return { kind: "no_consent", channel };
  return null;
}
