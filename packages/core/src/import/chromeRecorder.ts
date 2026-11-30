// Import of Chrome DevTools Recorder JSON (@puppeteer/replay format) — Plan item 8.
// Selectors are converted to M10 locators; aria/ selectors become role+name or text locators.
import type { Locator, Step, StepType, TestDefinition } from "../types.js";

interface ChromeStep {
  type: string;
  url?: string;
  selectors?: (string | string[])[];
  value?: string;
  key?: string;
  button?: string;
  frame?: number[];
  target?: string;
  width?: number;
  height?: number;
  assertedEvents?: { type: string; url?: string; title?: string }[];
  count?: number;
  operator?: string;
  visible?: boolean;
  properties?: Record<string, unknown>;
  attributes?: Record<string, string>;
  x?: number;
  y?: number;
  duration?: number;
}

interface ChromeRecording {
  title?: string;
  steps?: ChromeStep[];
}

let counter = 0;
const newId = () => `imp-${Date.now().toString(36)}-${(counter++).toString(36)}`;

function convertSelector(sel: string | string[]): Locator | null {
  // Selectors piercing shadow roots / frames come as arrays; only the single-part form is supported.
  const parts = Array.isArray(sel) ? sel : [sel];
  if (parts.length !== 1) return null;
  const s = parts[0];
  if (s.startsWith("aria/")) {
    const rest = s.slice(5);
    const m = rest.match(/^(.*)\[role="([^"]+)"\]$/);
    if (m) return { kind: "role", value: `${m[2]}|${m[1]}` };
    return { kind: "text", value: rest };
  }
  if (s.startsWith("xpath/")) return { kind: "xpath", value: s.slice(6) };
  if (s.startsWith("text/")) return { kind: "text", value: s.slice(5) };
  if (s.startsWith("pierce/")) return { kind: "css", value: s.slice(7) };
  const tid = s.match(/^\[(data-[\w-]+)=['"]?([^'"\]]+)['"]?\]$/);
  if (tid) return { kind: "testid", value: `${tid[1]}=${tid[2]}` };
  const id = s.match(/^#([A-Za-z][\w-]*)$/);
  if (id) return { kind: "id", value: id[1] };
  return { kind: "css", value: s };
}

function locatorsOf(step: ChromeStep): Locator[] {
  const out: Locator[] = [];
  for (const sel of step.selectors ?? []) {
    const loc = convertSelector(sel);
    if (loc && !out.some((o) => o.kind === loc.kind && o.value === loc.value)) out.push(loc);
  }
  const rank = ["testid", "role", "label", "placeholder", "id", "name", "css", "text", "xpath"];
  return out.sort((a, b) => rank.indexOf(a.kind) - rank.indexOf(b.kind));
}

export interface ImportResult {
  test: TestDefinition;
  warnings: string[];
}

export function importChromeRecording(json: unknown): ImportResult {
  const rec = json as ChromeRecording;
  if (!rec || !Array.isArray(rec.steps)) throw new Error("Not a Chrome DevTools Recorder export: missing steps[]");
  const warnings: string[] = [];
  const steps: Step[] = [];
  let startUrl = "";
  let viewport: TestDefinition["viewport"];

  rec.steps.forEach((cs, i) => {
    const target = cs.selectors ? { locators: locatorsOf(cs) } : undefined;
    if (cs.frame && cs.frame.length) warnings.push(`Step ${i + 1}: frame indexes are not supported; the step runs in the top document`);
    if (target && !target.locators.length) warnings.push(`Step ${i + 1}: no supported selector (shadow DOM chains are not supported)`);
    const push = (type: StepType, extra: Partial<Step> = {}) => steps.push({ id: newId(), type, target, ...extra });
    switch (cs.type) {
      case "setViewport":
        viewport = { width: cs.width ?? 1280, height: cs.height ?? 800 };
        break;
      case "navigate":
        if (!startUrl) startUrl = cs.url ?? "";
        steps.push({ id: newId(), type: "navigate", value: cs.url });
        for (const ev of cs.assertedEvents ?? []) {
          if (ev.title) steps.push({ id: newId(), type: "assertTitle", expected: { text: ev.title, match: "equals" } });
        }
        break;
      case "click":
        push(cs.button === "secondary" ? "rightclick" : "click");
        break;
      case "doubleClick":
        push("dblclick");
        break;
      case "hover":
        push("hover");
        break;
      case "change":
        push("fill", { value: cs.value ?? "" });
        break;
      case "keyDown":
        if (cs.key && ["Enter", "Escape", "Tab"].includes(cs.key)) steps.push({ id: newId(), type: "press", value: cs.key });
        break;
      case "keyUp":
        break;
      case "scroll":
        steps.push({ id: newId(), type: "scroll", value: String(cs.y ?? 0), target });
        break;
      case "waitForElement":
        if (cs.visible === false) push("assertHidden");
        else if (typeof cs.count === "number" && cs.count !== 1) push("assertCount", { expected: { count: cs.count } });
        else push("assertVisible");
        break;
      case "waitForExpression":
        warnings.push(`Step ${i + 1}: waitForExpression is not supported and was skipped`);
        break;
      case "close":
        break;
      default:
        warnings.push(`Step ${i + 1}: unsupported step type "${cs.type}" skipped`);
    }
    if (cs.assertedEvents?.some((e) => e.type === "navigation" && e.url) && cs.type !== "navigate") {
      const url = cs.assertedEvents.find((e) => e.url)!.url!;
      steps.push({ id: newId(), type: "assertUrl", expected: { text: url, match: "equals" } });
    }
  });

  if (!startUrl) throw new Error("Recording has no navigate step");
  // The first navigate is the test's start URL.
  const first = steps.findIndex((s) => s.type === "navigate");
  if (first >= 0) steps.splice(first, 1);
  return { test: { name: rec.title || "Imported recording", startUrl, viewport, steps }, warnings };
}
