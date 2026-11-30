// Replay-time element resolution with safe self-healing.
//   B1 multi-locator agreement (voting)
//   B2 weighted similarity scoring (Similo) against the recorded fingerprint
//   B3 visual-overlap equivalence (VON) when ranking distinct candidates
//   C1 threshold + margin gate, C2 semantic consistency, C4 record-time candidates only
// Runs inside the page.
import type {
  CandidateScore,
  Fingerprint,
  HealingSettings,
  Locator,
  LocatorKind,
  ResolveResult,
  StepType,
  Target,
} from "../types.js";
import {
  INTERACTIVE_ROLES,
  MARKER_ATTR,
  accessibleName,
  docRect,
  getRole,
  getTestId,
  iou,
  isOverlay,
  isVisible,
  jaccard,
  labelText,
  levenshteinSim,
  randomId,
  stableClasses,
  textOf,
  wordOverlap,
} from "./dom.js";
import { captureFingerprint, neighbourTexts } from "./fingerprint.js";
import { generateLocators, queryAll } from "./locators.js";

/** Historical stability weight per locator kind, used for voting (B1). */
const KIND_WEIGHT: Record<LocatorKind, number> = {
  testid: 1.0,
  role: 0.9,
  label: 0.85,
  id: 0.85,
  placeholder: 0.7,
  name: 0.7,
  text: 0.6,
  css: 0.5,
  xpath: 0.4,
};

let markCounter = 0;

export function unmarkAll(doc: Document = document): void {
  doc.querySelectorAll(`[${MARKER_ATTR}]`).forEach((e) => e.removeAttribute(MARKER_ATTR));
}

export function mark(el: Element): string {
  unmarkAll(el.ownerDocument);
  const token = `m${++markCounter}-${randomId().slice(0, 8)}`;
  el.setAttribute(MARKER_ATTR, token);
  return token;
}

// ── Similarity (B2) ─────────────────────────────────────────────────────────

interface Prop {
  weight: number;
  sim: (fp: Fingerprint, el: Element, cache: Partial<Fingerprint>) => number | null;
}

function lazy<K extends keyof Fingerprint>(cache: Partial<Fingerprint>, key: K, fn: () => Fingerprint[K]): Fingerprint[K] {
  if (!(key in cache)) cache[key] = fn();
  return cache[key] as Fingerprint[K];
}

const exact = (a?: string, b?: string) => (a ? (a === b ? 1 : 0) : null);
const fuzzy = (a?: string, b?: string) => (a ? (b ? levenshteinSim(a, b) : 0) : null);

const PROPS: Prop[] = [
  { weight: 1.5, sim: (fp, el) => (fp.tag === el.tagName.toLowerCase() ? 1 : 0) },
  // Identifiers use edit-distance similarity (as in Similo), so a rename such as
  // "buy-btn" -> "buy-button" keeps partial credit while an unrelated name scores ~0.
  { weight: 1.5, sim: (fp, el) => fuzzy(fp.id, el.id || undefined) },
  { weight: 1.5, sim: (fp, el) => fuzzy(fp.name, el.getAttribute("name") || undefined) },
  { weight: 1.5, sim: (fp, el) => fuzzy(fp.testId, testIdOf(el)) },
  {
    weight: 1.5,
    sim: (fp, el, c) => (fp.text ? levenshteinSim(fp.text, lazy(c, "text", () => textOf(el, 100)) || "") : null),
  },
  {
    weight: 1.5,
    sim: (fp, el, c) =>
      fp.neighbourTexts && fp.neighbourTexts.length
        ? wordOverlap(fp.neighbourTexts, lazy(c, "neighbourTexts", () => neighbourTexts(el)) || [])
        : null,
  },
  {
    weight: 1.0,
    sim: (fp, el, c) =>
      fp.accessibleName ? levenshteinSim(fp.accessibleName, lazy(c, "accessibleName", () => accessibleName(el)) || "") : null,
  },
  { weight: 1.0, sim: (fp, el) => exact(fp.role, getRole(el) || undefined) },
  { weight: 1.0, sim: (fp, el) => (fp.label ? levenshteinSim(fp.label, labelText(el)) : null) },
  { weight: 1.0, sim: (fp, el) => exact(fp.placeholder, el.getAttribute("placeholder") || undefined) },
  { weight: 0.5, sim: (fp, el) => (fp.classes && fp.classes.length ? jaccard(fp.classes, stableClasses(el)) : null) },
  { weight: 0.5, sim: (fp, el) => (fp.href ? levenshteinSim(fp.href, el.getAttribute("href") || "") : null) },
  { weight: 0.5, sim: (fp, el) => exact(fp.alt, el.getAttribute("alt") || undefined) },
  { weight: 0.5, sim: (fp, el) => exact(fp.type, el.getAttribute("type") || undefined) },
  {
    weight: 0.5,
    sim: (fp, el) => {
      if (!fp.rect) return null;
      const r = docRect(el);
      const d = Math.hypot(r.x + r.width / 2 - (fp.rect.x + fp.rect.width / 2), r.y + r.height / 2 - (fp.rect.y + fp.rect.height / 2));
      return d <= 100 ? 1 : Math.max(0, 1 - (d - 100) / 400);
    },
  },
  {
    weight: 0.5,
    sim: (fp, el) => {
      if (!fp.rect || !fp.rect.width || !fp.rect.height) return null;
      const r = docRect(el);
      const a1 = fp.rect.width * fp.rect.height;
      const a2 = r.width * r.height;
      return a1 && a2 ? Math.min(a1, a2) / Math.max(a1, a2) : 0;
    },
  },
];

let currentTestIdAttrs: string[] = [];
function testIdOf(el: Element): string | undefined {
  const t = getTestId(el, currentTestIdAttrs);
  return t ? `${t.attr}=${t.value}` : undefined;
}

export function similarity(fp: Fingerprint, el: Element): number {
  let total = 0;
  let wsum = 0;
  const cache: Partial<Fingerprint> = {};
  for (const p of PROPS) {
    const s = p.sim(fp, el, cache);
    if (s === null) continue;
    total += p.weight * s;
    wsum += p.weight;
  }
  return wsum ? total / wsum : 0;
}

/** Cheap pre-score used to shortlist candidates before the full similarity pass. */
function quickScore(fp: Fingerprint, el: Element): number {
  let s = 0;
  if (fp.tag === el.tagName.toLowerCase()) s += 2;
  if (fp.id && fp.id === el.id) s += 2;
  if (fp.name && fp.name === el.getAttribute("name")) s += 2;
  if (fp.role && fp.role === getRole(el)) s += 1;
  const t = textOf(el, 100);
  if (fp.text && t) s += 2 * levenshteinSim(fp.text, t);
  if (fp.classes && fp.classes.length) s += jaccard(fp.classes, stableClasses(el));
  return s;
}

// ── Semantic consistency (C2) ───────────────────────────────────────────────

const FILLABLE = new Set(["INPUT", "TEXTAREA", "SELECT"]);

export function semanticallyCompatible(fp: Fingerprint | undefined, el: Element, stepType: StepType): string | null {
  const tag = el.tagName;
  const role = getRole(el);
  if (stepType === "fill" && !FILLABLE.has(tag) && !(el as HTMLElement).isContentEditable && role !== "textbox") {
    return `cannot type into <${tag.toLowerCase()}>`;
  }
  if (stepType === "select" && tag !== "SELECT" && role !== "combobox" && role !== "listbox") {
    return `cannot select an option in <${tag.toLowerCase()}>`;
  }
  if ((stepType === "check" || stepType === "uncheck") && !["checkbox", "radio", "switch", "menuitemcheckbox"].includes(role)) {
    return `element is not a checkbox (role "${role || "none"}")`;
  }
  if (!fp) return null;
  if (fp.type && el.getAttribute("type") && fp.type !== el.getAttribute("type") && tag === "INPUT") {
    return `input type changed from "${fp.type}" to "${el.getAttribute("type")}"`;
  }
  if (fp.role && INTERACTIVE_ROLES.has(fp.role) && !INTERACTIVE_ROLES.has(role)) {
    const inner = el.querySelector("a[href],button,input,select,textarea,[role=button],[role=link]");
    if (!inner) return `recorded a ${fp.role}, found a non-interactive <${tag.toLowerCase()}>`;
  }
  if (fp.accessibleName) {
    const name = accessibleName(el);
    if (name && levenshteinSim(fp.accessibleName.toLowerCase(), name.toLowerCase()) < 0.5) {
      return `accessible name changed from "${fp.accessibleName}" to "${name}"`;
    }
  }
  return null;
}

// ── Resolution ──────────────────────────────────────────────────────────────

export interface ResolveOptions {
  stepType: StepType;
  healing: HealingSettings;
  testIdAttrs: string[];
  /** Only exact locators (used during the first part of the wait window). */
  exactOnly?: boolean;
  /** Assertion targets for hidden/count must not require visibility. */
  requireVisible?: boolean;
}

function describeCandidate(el: Element, score: number): CandidateScore {
  return { score: Math.round(score * 1000) / 1000, tag: el.tagName.toLowerCase(), text: (accessibleName(el) || textOf(el, 50)).slice(0, 50) };
}

function success(
  el: Element,
  via: "primary" | "backup" | "similarity",
  opts: ResolveOptions,
  extra: Partial<Extract<ResolveResult, { status: "found" }>>,
): ResolveResult {
  const marker = mark(el);
  const result: Extract<ResolveResult, { status: "found" }> = {
    status: "found",
    via,
    agreement: 1,
    marker,
    warnings: [],
    ...extra,
  };
  if (via !== "primary" || result.agreement < 1) {
    result.suggested = generateLocators(el, opts.testIdAttrs);
    result.suggestedFingerprint = captureFingerprint(el, opts.testIdAttrs, false);
  }
  return result;
}

export function resolveTarget(target: Target, opts: ResolveOptions, doc: Document = document): ResolveResult {
  currentTestIdAttrs = opts.testIdAttrs;
  const requireVisible = opts.requireVisible ?? true;
  const locators: Locator[] = target.locators || [];

  // B1: evaluate every recorded locator and vote.
  const votes = new Map<Element, { weight: number; indices: number[] }>();
  let resolvedWeight = 0;
  let primaryEl: Element | null = null;
  const brokenKinds: string[] = [];
  locators.forEach((loc, i) => {
    const hits = queryAll(loc, doc).filter((e) => !requireVisible || isVisible(e));
    if (hits.length !== 1) {
      brokenKinds.push(`${loc.kind}${hits.length > 1 ? ` (${hits.length} matches)` : ""}`);
      return;
    }
    const el = hits[0];
    if (i === 0) primaryEl = el;
    const w = KIND_WEIGHT[loc.kind] ?? 0.5;
    resolvedWeight += w;
    const v = votes.get(el) ?? { weight: 0, indices: [] };
    v.weight += w;
    v.indices.push(i);
    votes.set(el, v);
  });

  if (votes.size > 0) {
    const ranked = Array.from(votes.entries()).sort((a, b) => b[1].weight - a[1].weight);
    const [winner, wv] = ranked[0];
    const agreement = resolvedWeight ? wv.weight / resolvedWeight : 0;
    const warnings: string[] = [];
    if (ranked.length > 1) {
      warnings.push(`Locators disagree: ${ranked.length} different elements matched`);
    }
    if (agreement >= opts.healing.minAgreement || ranked.length === 1) {
      const idx = Math.min(...wv.indices);
      const via = idx === 0 ? "primary" : "backup";
      if (via === "backup") warnings.push(`Primary locator failed; found with backup locator #${idx} (${locators[idx].kind})`);
      if (brokenKinds.length && via === "primary" && ranked.length === 1 && brokenKinds.length < locators.length) {
        warnings.push(`Backup locators no longer match: ${brokenKinds.join(", ")}`);
      }
      const semantic = semanticallyCompatible(target.fingerprint, winner, opts.stepType);
      if (semantic && via !== "primary") {
        return { status: "rejected", reason: `Backup locator matched an incompatible element: ${semantic}` };
      }
      return success(winner, via, opts, { locatorIndex: idx, agreement, warnings });
    }
    // Low agreement: break the tie with the fingerprint (C1 margin rule).
    if (target.fingerprint) {
      const scored = ranked.map(([el]) => ({ el, score: similarity(target.fingerprint!, el) })).sort((a, b) => b.score - a.score);
      const best = scored[0];
      const second = scored[1]?.score ?? 0;
      if (best.score >= opts.healing.minScore && best.score - second >= opts.healing.minMargin) {
        const idx = Math.min(...(votes.get(best.el)?.indices ?? [0]));
        warnings.push(`Low locator agreement (${Math.round(agreement * 100)}%); chose the element closest to the recorded fingerprint`);
        return success(best.el, idx === 0 ? "primary" : "backup", opts, {
          locatorIndex: idx,
          agreement,
          score: best.score,
          secondScore: second,
          warnings,
          topCandidates: scored.slice(0, 3).map((s) => describeCandidate(s.el, s.score)),
        });
      }
    }
    return {
      status: "rejected",
      reason: `Locators matched ${ranked.length} different elements and none is clearly the recorded one`,
    };
  }

  if (opts.exactOnly) return { status: "not_found", reason: "No recorded locator matched" };
  if (!opts.healing.enabled || !target.fingerprint) {
    return { status: "not_found", reason: "No recorded locator matched and similarity healing is disabled" };
  }

  // B2: similarity scoring over visible candidates (C4: only the live DOM, never invented selectors).
  const fp = target.fingerprint;
  const all = Array.from(doc.querySelectorAll(fp.tag === "input" || fp.tag === "textarea" || fp.tag === "select" ? "input,textarea,select,[contenteditable],[role=textbox],[role=combobox]" : "*"))
    .filter((e) => !isOverlay(e) && !["HTML", "HEAD", "BODY", "SCRIPT", "STYLE", "META", "LINK", "NOSCRIPT"].includes(e.tagName))
    .slice(0, 5000);
  const ranked = all.map((el) => ({ el, q: quickScore(fp, el) })).sort((a, b) => b.q - a.q);
  const shortlist: typeof ranked = [];
  for (const c of ranked) {
    if (shortlist.length >= 40) break;
    if (!requireVisible || isVisible(c.el)) shortlist.push(c);
  }
  const scored = shortlist.map((c) => ({ el: c.el, score: similarity(fp, c.el), rect: docRect(c.el) })).sort((a, b) => b.score - a.score);
  if (!scored.length) return { status: "not_found", reason: "No candidate elements on the page" };

  // B3: collapse visually-overlapping nodes (IoU >= 0.85) into one visual element.
  const groups: { best: (typeof scored)[number]; members: typeof scored }[] = [];
  for (const c of scored) {
    const g = groups.find((gr) => iou(gr.best.rect, c.rect) >= 0.85 && c.rect.width > 0);
    if (g) g.members.push(c);
    else groups.push({ best: c, members: [c] });
  }
  const top = groups[0].best;
  const second = groups[1]?.best.score ?? 0;
  const topCandidates = groups.slice(0, 3).map((g) => describeCandidate(g.best.el, g.best.score));

  // C1: absolute threshold + margin.
  if (top.score < opts.healing.minScore) {
    return {
      status: "not_found",
      reason: `Best similar element scored ${top.score.toFixed(2)} (< ${opts.healing.minScore})`,
      topCandidates,
    };
  }
  if (top.score - second < opts.healing.minMargin) {
    return {
      status: "rejected",
      reason: `Ambiguous: best candidate ${top.score.toFixed(2)} vs second ${second.toFixed(2)} (margin < ${opts.healing.minMargin})`,
      topCandidates,
    };
  }
  // C2: semantic consistency.
  const semantic = semanticallyCompatible(fp, top.el, opts.stepType);
  if (semantic) return { status: "rejected", reason: `Similar element rejected: ${semantic}`, topCandidates };

  return success(top.el, "similarity", opts, {
    agreement: 0,
    score: top.score,
    secondScore: second,
    warnings: [`Element healed by similarity (score ${top.score.toFixed(2)}, margin ${(top.score - second).toFixed(2)})`],
    topCandidates,
  });
}
