/**
 * Who may reach what.
 *
 * The 10 roles and 17 feature areas are the matrix the prototype carried in
 * `app.js`, which enforced it in the browser by hiding nodes and keeping the
 * active role in `localStorage`. Here it is data the server reads: nothing in
 * this module runs in a page, and `authorize` is the only way in.
 */

export const FEATURES = {
  "workbench": "Workbench",
  "customers": "Customers",
  "sales": "Sales",
  "marketing": "Marketing",
  "contact": "Contact Center",
  "service": "Service",
  "onboarding": "Onboarding",
  "approvals": "Approvals",
  "analytics": "Analytics",
  "reports": "Reports",
  "knowledge": "Knowledge",
  "field": "Field Ops",
  "integration": "Integration",
  "ai": "AI",
  "tenant": "Tenant/Admin",
  "sectors": "Sector Packs",
  "portal": "Portal",
} as const satisfies Record<string, string>;

export type FeatureId = keyof typeof FEATURES;

export interface Role {
  readonly label: string;
  readonly persona: string;
  readonly features: readonly FeatureId[];
}

export const ROLES = {
  "commercial": {
    label: "Commercial & Onboarding",
    persona: "Relationship Manager / Sales Officer / Branch Officer",
    features: ["workbench", "customers", "sales", "marketing", "contact", "onboarding", "approvals", "analytics", "knowledge"],
  },
  "service": {
    label: "Service Agent",
    persona: "Service Agent / Contact Center Agent",
    features: ["workbench", "customers", "contact", "service", "onboarding", "approvals", "knowledge", "field"],
  },
  "compliance": {
    label: "Compliance Reviewer",
    persona: "Compliance Officer / Restricted Reviewer",
    features: ["workbench", "customers", "service", "onboarding", "approvals", "reports", "analytics", "knowledge"],
  },
  "supervisor": {
    label: "Supervisor",
    persona: "Supervisor / Branch Manager / Service Lead",
    features: ["workbench", "customers", "sales", "marketing", "contact", "service", "onboarding", "approvals", "analytics", "reports", "knowledge", "field", "integration", "ai"],
  },
  "admin": {
    label: "Tenant Admin",
    persona: "Tenant Admin / Platform Support",
    features: ["workbench", "approvals", "reports", "integration", "tenant", "ai", "sectors"],
  },
  "ai": {
    label: "AI Governance",
    persona: "AI Governance Officer",
    features: ["workbench", "ai", "knowledge", "approvals", "analytics", "reports"],
  },
  "marketing": {
    label: "Marketing",
    persona: "Marketing Operator",
    features: ["workbench", "customers", "sales", "marketing", "contact", "analytics", "reports", "knowledge"],
  },
  "field": {
    label: "Field Ops",
    persona: "Inspector / TRD Field Representative / Collections Officer",
    features: ["workbench", "customers", "service", "onboarding", "field", "knowledge", "approvals"],
  },
  "sector": {
    label: "Sector Pack",
    persona: "Sector Pack Author / QA Validation Lead / Release Authority",
    features: ["workbench", "sectors", "field", "tenant", "integration", "approvals", "ai"],
  },
  "customer": {
    label: "Customer Portal",
    persona: "Self-service customer",
    features: ["portal"],
  },
  /**
   * The agent itself, which the prototype had no identity for.
   *
   * Its AI command centre acted without one and a breach screen reported
   * afterwards, so there was nobody to refuse. An agent wears this and reaches
   * only `ai`, which is the area it may append a proposal to; `supervision.ts`
   * refuses it everything else. The `ai` role above is the human who decides
   * what the agent proposed.
   */
  agent: {
    label: "Supervised agent",
    persona: "Automated assistant, acting only by proposal",
    features: ["ai"],
  },
} as const satisfies Record<string, Role>;

export type RoleId = keyof typeof ROLES;

export const ROLE_IDS = Object.keys(ROLES) as readonly RoleId[];
export const FEATURE_IDS = Object.keys(FEATURES) as readonly FeatureId[];

export function isRoleId(value: string): value is RoleId {
  return Object.hasOwn(ROLES, value);
}

export function isFeatureId(value: string): value is FeatureId {
  return Object.hasOwn(FEATURES, value);
}

/** Whether `role` may reach `feature`. The whole access decision. */
export function authorize(role: RoleId, feature: FeatureId): boolean {
  return (ROLES[role].features as readonly FeatureId[]).includes(feature);
}

/**
 * The features `role` may reach, for building a navigation.
 *
 * Returned so a surface can render its own menu, never so a surface can decide
 * access: every request is checked again with `authorize`.
 */
export function featuresFor(role: RoleId): readonly FeatureId[] {
  return ROLES[role].features;
}
