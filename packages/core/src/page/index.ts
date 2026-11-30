// Entry point of the in-page bundle. Installs `window.__m10` once per document.
import type { HealingSettings, Locator, MutationHint, Target } from "../types.js";
import { DEFAULT_HEALING, DEFAULT_TEST_ID_ATTRIBUTES } from "../types.js";
import type { StepType } from "../types.js";
import { describe, isOverlay, isVisible, textOf } from "./dom.js";
import { captureFingerprint } from "./fingerprint.js";
import { cssFor, generateLocators, queryAll } from "./locators.js";
import { getMode, setMode, startRecorder, stopRecorder, targetFor } from "./recorder.js";
import type { RecorderMode, RecorderOptions } from "./recorder.js";
import { resolveTarget, unmarkAll } from "./resolve.js";
import {
  actionability,
  anyVisible,
  checkHint,
  clearHighlight,
  countMatches,
  highlightLocator,
  installTracking,
  pendingRequests,
  readState,
  waitQuiet,
} from "./runtime.js";
import { collectVitals, startVitals } from "./vitals.js";

interface Config {
  testIdAttributes: string[];
  healing: HealingSettings;
}

const config: Config = {
  testIdAttributes: DEFAULT_TEST_ID_ATTRIBUTES,
  healing: DEFAULT_HEALING,
};

export interface LayoutNode {
  path: string;
  tag: string;
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
}

/** Structural snapshot of visible element boxes, keyed by DOM path, for layout comparison. */
function layoutSnapshot(limit = 2500): LayoutNode[] {
  const out: LayoutNode[] = [];
  const walk = (el: Element, path: string) => {
    if (out.length >= limit) return;
    const children = Array.from(el.children);
    children.forEach((c, i) => {
      if (out.length >= limit || isOverlay(c)) return;
      const tag = c.tagName.toLowerCase();
      if (["script", "style", "noscript", "template", "meta", "link", "head"].includes(tag)) return;
      const p = `${path}/${tag}[${i}]`;
      const r = c.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && isVisible(c)) {
        out.push({
          path: p,
          tag,
          x: Math.round(r.left + scrollX),
          y: Math.round(r.top + scrollY),
          width: Math.round(r.width),
          height: Math.round(r.height),
          text: c.children.length === 0 ? textOf(c, 40) || undefined : undefined,
        });
      }
      walk(c, p);
    });
  };
  if (document.body) walk(document.body, "body");
  return out;
}

function prepareConfig(opts: Partial<Config> = {}): void {
  if (opts.testIdAttributes) {
    config.testIdAttributes = [
      ...opts.testIdAttributes,
      ...DEFAULT_TEST_ID_ATTRIBUTES.filter((a) => !opts.testIdAttributes!.includes(a)),
    ];
  }
  if (opts.healing) config.healing = { ...DEFAULT_HEALING, ...opts.healing };
}

const api = {
  version: "1.0.0",
  configure: prepareConfig,
  // Locators
  generateLocators: (el: Element) => generateLocators(el, config.testIdAttributes),
  cssFor: (el: Element) => cssFor(el, config.testIdAttributes),
  fingerprint: (el: Element) => captureFingerprint(el, config.testIdAttributes),
  targetFor: (el: Element) => targetFor(el),
  count: (locator: Locator, onlyVisible = true) => countMatches(locator, onlyVisible),
  // Replay
  resolve: (target: Target, stepType: StepType, opts: { exactOnly?: boolean; requireVisible?: boolean } = {}) =>
    resolveTarget(target, {
      stepType,
      healing: config.healing,
      testIdAttrs: config.testIdAttributes,
      exactOnly: opts.exactOnly,
      requireVisible: opts.requireVisible ?? !["assertHidden", "assertCount"].includes(stepType),
    }),
  actionability,
  readState,
  anyVisible,
  unmark: () => unmarkAll(),
  waitQuiet,
  pendingRequests,
  checkHint: (hint: MutationHint) => checkHint(hint),
  // Step editor
  highlight: (locator: Locator) => highlightLocator(locator),
  clearHighlight,
  describeLocator: (locator: Locator) => queryAll(locator).slice(0, 5).map(describe),
  // Recorder
  recorder: {
    start: (opts: RecorderOptions = {}) => {
      prepareConfig({ testIdAttributes: opts.testIdAttributes });
      startRecorder({ ...opts, testIdAttributes: config.testIdAttributes });
    },
    stop: stopRecorder,
    setMode: (mode: RecorderMode) => setMode(mode),
    getMode,
  },
  // Compare + analytics
  layoutSnapshot,
  startVitals,
  collectVitals,
};

export type M10PageApi = typeof api;

declare global {
  interface Window {
    __m10?: M10PageApi;
  }
}

if (!window.__m10) {
  window.__m10 = api;
  installTracking();
}
