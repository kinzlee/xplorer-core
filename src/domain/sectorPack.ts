import { isRoleId, type RoleId } from "./roles.ts";
import { isChannel, type Channel } from "./notification.ts";
import type { ApprovalPolicy } from "./onboarding.ts";

/**
 * A sector pack: the behaviour a tenant runs on, as data.
 *
 * The handover's screens author, validate, diff, promote and pin these, which
 * is a release pipeline for configuration rather than a settings page. So a
 * pack is a versioned artefact that is published once and never edited: a
 * tenant pins a version, and changing behaviour means publishing a new version
 * and pinning that. A decision taken last year can then still name the pack it
 * was taken under, and mean it.
 */
export interface SectorPack {
  readonly id: string;
  readonly version: string;
  readonly label: string;
  readonly approval: {
    readonly deciderRoles: readonly RoleId[];
    readonly makerMayCheck: boolean;
    readonly requiredDocumentKinds: readonly string[];
  };
  readonly consentDefaults: {
    readonly channels: readonly Channel[];
    readonly basis: string;
  };
}

/** `insurance@1.0.0`: how a pack is named wherever one is pinned or cited. */
export function packRef(pack: { id: string; version: string }): string {
  return `${pack.id}@${pack.version}`;
}

export interface PackProblem {
  readonly at: string;
  readonly says: string;
}

const SEMVER = /^\d+\.\d+\.\d+$/;
const NAME = /^[a-z][a-z0-9_-]*$/;

/**
 * Everything wrong with a candidate pack, rather than the first thing.
 *
 * An author fixing one problem per publish is the slow way to find four, and
 * the authoring screen is meant to show them together.
 */
export function validatePack(value: unknown): readonly PackProblem[] {
  const problems: PackProblem[] = [];
  const say = (at: string, says: string) => problems.push({ at, says });

  if (typeof value !== "object" || value === null) {
    return [{ at: "", says: "a pack is an object" }];
  }
  const pack = value as Record<string, unknown>;

  if (typeof pack["id"] !== "string" || !NAME.test(pack["id"])) {
    say("id", "lower-case letters, digits, hyphen and underscore, starting with a letter");
  }
  if (typeof pack["version"] !== "string" || !SEMVER.test(pack["version"])) {
    say("version", "three dot-separated numbers, as 1.0.0");
  }
  if (typeof pack["label"] !== "string" || pack["label"].trim() === "") {
    say("label", "a name a person reads");
  }

  const approval = pack["approval"] as Record<string, unknown> | undefined;
  if (typeof approval !== "object" || approval === null) {
    say("approval", "an object holding deciderRoles, makerMayCheck and requiredDocumentKinds");
  } else {
    const roles = approval["deciderRoles"];
    if (!Array.isArray(roles) || roles.length === 0) {
      say("approval.deciderRoles", "at least one role, or nothing could ever be decided");
    } else {
      for (const role of roles) {
        if (typeof role !== "string" || !isRoleId(role)) {
          say("approval.deciderRoles", `no such role: ${String(role)}`);
        }
      }
    }
    if (typeof approval["makerMayCheck"] !== "boolean") {
      say("approval.makerMayCheck", "true or false, said out loud");
    }
    const kinds = approval["requiredDocumentKinds"];
    if (!Array.isArray(kinds)) {
      say("approval.requiredDocumentKinds", "a list of document kinds, empty if none are required");
    } else if (new Set(kinds).size !== kinds.length) {
      say("approval.requiredDocumentKinds", "a kind is named twice");
    }
  }

  const consent = pack["consentDefaults"] as Record<string, unknown> | undefined;
  if (typeof consent !== "object" || consent === null) {
    say("consentDefaults", "an object holding channels and basis");
  } else {
    const channels = consent["channels"];
    if (!Array.isArray(channels)) {
      say("consentDefaults.channels", "a list of channels, empty if none are assumed");
    } else {
      for (const channel of channels) {
        if (typeof channel !== "string" || !isChannel(channel)) {
          say("consentDefaults.channels", `no such channel: ${String(channel)}`);
        }
      }
    }
    if (typeof consent["basis"] !== "string" || consent["basis"].trim() === "") {
      say("consentDefaults.basis", "why the consent is held, in words");
    }
  }

  return problems;
}

/**
 * The approval policy a pack imposes.
 *
 * The policy id names the pack and its version, so an approval records the
 * exact configuration it was taken under and a later pack cannot change what a
 * past decision meant.
 */
export function policyOf(pack: SectorPack): ApprovalPolicy {
  return {
    id: packRef(pack),
    deciderRoles: pack.approval.deciderRoles,
    makerMayCheck: pack.approval.makerMayCheck,
    requiredDocumentKinds: pack.approval.requiredDocumentKinds,
  };
}

export interface PackChange {
  readonly at: string;
  readonly from: string;
  readonly to: string;
}

/**
 * What changed between two versions, field by field.
 *
 * What `tenant-config-diff` shows. Reading two versions is the whole operation
 * because a published pack never changes, so a diff is a pure comparison of
 * two values rather than a history to walk.
 */
export function diffPacks(before: SectorPack, after: SectorPack): readonly PackChange[] {
  const changes: PackChange[] = [];
  const compare = (at: string, from: unknown, to: unknown) => {
    const a = JSON.stringify(from);
    const b = JSON.stringify(to);
    if (a !== b) changes.push({ at, from: a, to: b });
  };

  compare("label", before.label, after.label);
  compare("approval.deciderRoles", before.approval.deciderRoles, after.approval.deciderRoles);
  compare("approval.makerMayCheck", before.approval.makerMayCheck, after.approval.makerMayCheck);
  compare(
    "approval.requiredDocumentKinds",
    before.approval.requiredDocumentKinds,
    after.approval.requiredDocumentKinds,
  );
  compare("consentDefaults.channels", before.consentDefaults.channels, after.consentDefaults.channels);
  compare("consentDefaults.basis", before.consentDefaults.basis, after.consentDefaults.basis);
  return changes;
}
