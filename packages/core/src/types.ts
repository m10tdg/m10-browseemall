// Shared domain model for recorded tests, locators and run results.
// Used by the in-page runtime, the API, the runner and the exporters.

/** Locator kinds, ordered from most to least stable (methodology A1). */
export const LOCATOR_KINDS = [
  "testid",
  "role",
  "label",
  "placeholder",
  "id",
  "name",
  "css",
  "text",
  "xpath",
] as const;
export type LocatorKind = (typeof LOCATOR_KINDS)[number];

export interface Locator {
  kind: LocatorKind;
  /**
   * Kind-specific value.
   * - testid: `attr=value` (e.g. `data-testid=login`)
   * - role: `role|accessible name` (e.g. `button|Sign in`)
   * - label / placeholder / text / id / name: the raw string
   * - css / xpath: the selector
   */
  value: string;
  /** Optional container scope (methodology A5): a CSS selector that uniquely identifies the anchor. */
  scope?: string;
  /** Number of matches at record time (1 = unique). */
  matches?: number;
}

/** Rich snapshot of the target element captured at record time (methodology A6). */
export interface Fingerprint {
  tag: string;
  id?: string;
  name?: string;
  classes?: string[];
  type?: string;
  href?: string;
  alt?: string;
  role?: string;
  accessibleName?: string;
  text?: string;
  placeholder?: string;
  label?: string;
  testId?: string;
  neighbourTexts?: string[];
  xpath?: string;
  rect?: { x: number; y: number; width: number; height: number };
  ancestorPath?: string[];
  /** Anchor container text (e.g. product card heading) for disambiguation. */
  anchorText?: string;
}

export interface Target {
  /** iframe chain from the top document, each entry a CSS selector valid in its parent frame. */
  frames?: string[];
  /** Ordered locators. index 0 = primary, others = backups captured from the real DOM (C4). */
  locators: Locator[];
  fingerprint?: Fingerprint;
}

/** DOM mutations observed after an action during recording (methodology F3). */
export interface MutationHint {
  appeared?: string[];
  disappeared?: string[];
  urlChanged?: boolean;
}

export const ACTION_TYPES = [
  "navigate",
  "click",
  "dblclick",
  "rightclick",
  "hover",
  "fill",
  "press",
  "select",
  "check",
  "uncheck",
  "scroll",
  "upload",
  "wait",
  "screenshot",
  "dialog",
] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

/** Assertion types (Plan item 1, methodology E2). */
export const ASSERTION_TYPES = [
  "assertText",
  "assertVisible",
  "assertHidden",
  "assertValue",
  "assertChecked",
  "assertEnabled",
  "assertUrl",
  "assertTitle",
  "assertCount",
] as const;
export type AssertionType = (typeof ASSERTION_TYPES)[number];

export type StepType = ActionType | AssertionType;

export type TextMatch = "equals" | "contains" | "regex";

export interface Step {
  id: string;
  type: StepType;
  /** Present for element steps. */
  target?: Target;
  /** navigate: URL; fill: text; press: key; select: option value; wait: ms; dialog: accept|dismiss */
  value?: string;
  /** Assertion expectations. Never changed by healing (C3). */
  expected?: {
    text?: string;
    match?: TextMatch;
    count?: number;
    checked?: boolean;
    enabled?: boolean;
  };
  /** Free-text description shown in the UI. */
  description?: string;
  /** Post-action expectations captured during recording. */
  waitHint?: MutationHint;
  /** Step-level timeout override in ms. */
  timeoutMs?: number;
  /** If true, a failure of this step does not fail the test. */
  optional?: boolean;
}

export interface TestDefinition {
  name: string;
  startUrl: string;
  viewport?: { width: number; height: number };
  steps: Step[];
}

export function isAssertion(type: StepType): type is AssertionType {
  return (ASSERTION_TYPES as readonly string[]).includes(type);
}

export function needsTarget(type: StepType): boolean {
  return ![
    "navigate",
    "press",
    "wait",
    "screenshot",
    "dialog",
    "assertUrl",
    "assertTitle",
  ].includes(type);
}

// ── Resolution / healing results ────────────────────────────────────────────

/** How an element was located at replay (methodology G1). */
export type FoundVia = "primary" | "backup" | "similarity";

export interface CandidateScore {
  score: number;
  tag: string;
  text?: string;
  locator?: Locator;
}

export interface ResolveOk {
  status: "found";
  via: FoundVia;
  /** Index into target.locators when via is primary/backup. */
  locatorIndex?: number;
  /** Weighted share of locators agreeing on the element (B1), 0..1. */
  agreement: number;
  /** Similarity score when via = similarity (B2/B3), 0..1. */
  score?: number;
  secondScore?: number;
  marker: string;
  /** Freshly generated locators for the found element, used for one-click repair (G2). */
  suggested?: Locator[];
  suggestedFingerprint?: Fingerprint;
  warnings: string[];
  topCandidates?: CandidateScore[];
}

export interface ResolveFail {
  status: "not_found" | "rejected";
  reason: string;
  topCandidates?: CandidateScore[];
}

export type ResolveResult = ResolveOk | ResolveFail;

export interface ActionabilityResult {
  ok: boolean;
  /** attached | visible | stable | enabled | receives-events */
  failed?: "attached" | "visible" | "stable" | "enabled" | "receives-events";
  /** Description of the element covering the target, for overlay reports (H3). */
  coveredBy?: string;
  center?: { x: number; y: number };
}

/** Failure classes (methodology H1). */
export type FailureClass =
  | "locator"
  | "healing_rejected"
  | "assertion"
  | "timing"
  | "navigation"
  | "authentication"
  | "browser_crash"
  | "script";

export type StepStatus = "passed" | "failed" | "skipped" | "healed";

export interface StepResult {
  stepId: string;
  index: number;
  type: StepType;
  status: StepStatus;
  durationMs: number;
  via?: FoundVia;
  locatorIndex?: number;
  score?: number;
  agreement?: number;
  warnings: string[];
  message?: string;
  failureClass?: FailureClass;
  actual?: string;
  suggested?: Locator[];
  suggestedFingerprint?: Fingerprint;
  topCandidates?: CandidateScore[];
  screenshotKey?: string;
  attempts?: number;
}

export interface RecorderSettings {
  /** Custom automation attributes, ranked first (Plan item 4 / A2). */
  testIdAttributes: string[];
}

export const DEFAULT_TEST_ID_ATTRIBUTES = [
  "data-testid",
  "data-test-id",
  "data-test",
  "data-qa",
  "data-qa-id",
  "data-cy",
];

export interface HealingSettings {
  /** Allow similarity-based healing at all (B2/B3). */
  enabled: boolean;
  /** Absolute threshold (C1). */
  minScore: number;
  /** Required gap between best and second-best (C1). */
  minMargin: number;
  /** Minimum agreement share between exact locators before a warning (B1). */
  minAgreement: number;
}

export const DEFAULT_HEALING: HealingSettings = {
  enabled: true,
  minScore: 0.75,
  minMargin: 0.15,
  minAgreement: 0.5,
};
