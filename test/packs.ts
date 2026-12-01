import type { SectorPack } from "../src/domain/sectorPack.ts";

/**
 * Two packs that differ in every way a pack can, so a test that passes under
 * both is testing the mechanism rather than one set of values.
 */

export const INSURANCE: SectorPack = {
  id: "insurance",
  version: "1.0.0",
  label: "Insurance, retail",
  approval: {
    deciderRoles: ["compliance", "supervisor"],
    makerMayCheck: false,
    requiredDocumentKinds: ["passport", "utility_bill"],
  },
  consentDefaults: { channels: ["email"], basis: "policy application" },
};

export const BANKING: SectorPack = {
  id: "banking",
  version: "2.0.0",
  label: "Banking, retail accounts",
  approval: {
    deciderRoles: ["supervisor"],
    makerMayCheck: false,
    requiredDocumentKinds: ["passport", "utility_bill", "bvn"],
  },
  consentDefaults: { channels: ["email", "sms"], basis: "account opening" },
};

/** The next insurance version: a looser rule, to diff against 1.0.0. */
export const INSURANCE_NEXT: SectorPack = {
  ...INSURANCE,
  version: "1.1.0",
  label: "Insurance, retail and SME",
  approval: { ...INSURANCE.approval, requiredDocumentKinds: ["passport"] },
};
