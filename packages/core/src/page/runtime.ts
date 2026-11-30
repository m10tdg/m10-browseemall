// Replay helpers that run inside the page:
//   F1 actionability, F2/F4 condition waits (DOM quiet + pending network), F3 mutation hints,
//   assertion state reads (E2), highlight / match count for the step editor (G3).
import type { ActionabilityResult, Locator, MutationHint, Target } from "../types.js";
import { MARKER_ATTR, OVERLAY_ATTR, describe, isVisible, norm, visibleText } from "./dom.js";
import { queryAll } from "./locators.js";

// ── Network + DOM activity tracking ─────────────────────────────────────────

let pending = 0;
let lastMutation = Date.now();
let trackingInstalled = false;

export function installTracking(win: Window & typeof globalThis = window): void {
  if (trackingInstalled) return;
  trackingInstalled = true;
  const origFetch = win.fetch?.bind(win);
  if (origFetch) {
    win.fetch = ((...args: Parameters<typeof fetch>) => {
      pending++;
      return origFetch(...args).finally(() => {
        pending = Math.max(0, pending - 1);
      });
    }) as typeof fetch;
  }
  const XHR = win.XMLHttpRequest;
  if (XHR) {
    const send = XHR.prototype.send;
    XHR.prototype.send = function (this: XMLHttpRequest, ...args: Parameters<XMLHttpRequest["send"]>) {
      pending++;
      this.addEventListener("loadend", () => {
        pending = Math.max(0, pending - 1);
      });
      return send.apply(this, args);
    };
  }
  const start = () => {
    new MutationObserver(() => {
      lastMutation = Date.now();
    }).observe(win.document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  };
  if (win.document.documentElement) start();
  else win.addEventListener("DOMContentLoaded", start, { once: true });
}

export function pendingRequests(): number {
  return pending;
}

/** Wait until the DOM has been quiet for `quietMs` and no fetch/XHR is pending (bounded). */
export function waitQuiet(quietMs = 300, timeoutMs = 3000): Promise<{ quiet: boolean; waitedMs: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const now = Date.now();
      const quiet = now - lastMutation >= quietMs && pending === 0 && document.readyState !== "loading";
      if (quiet) return resolve({ quiet: true, waitedMs: now - started });
      if (now - started >= timeoutMs) return resolve({ quiet: false, waitedMs: now - started });
      setTimeout(tick, 50);
    };
    tick();
  });
}

export function checkHint(hint: MutationHint): boolean {
  if (!hint.appeared || !hint.appeared.length) return true;
  return hint.appeared.every((css) => {
    try {
      const el = document.querySelector(css);
      return !!el && isVisible(el);
    } catch {
      return true;
    }
  });
}

// ── Actionability (F1) ──────────────────────────────────────────────────────

function byMarker(marker: string): Element | null {
  return document.querySelector(`[${MARKER_ATTR}="${marker}"]`);
}

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

export async function actionability(marker: string, opts: { checkEnabled?: boolean; checkHit?: boolean } = {}): Promise<ActionabilityResult> {
  const el = byMarker(marker);
  if (!el || !el.isConnected) return { ok: false, failed: "attached" };
  if (!isVisible(el)) return { ok: false, failed: "visible" };
  const rect0 = el.getBoundingClientRect();
  const inView = rect0.top >= 0 && rect0.left >= 0 && rect0.bottom <= innerHeight && rect0.right <= innerWidth;
  if (!inView) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
  // Stable: same bounding box in two consecutive animation frames.
  await nextFrame();
  const r1 = el.getBoundingClientRect();
  await nextFrame();
  const r2 = el.getBoundingClientRect();
  if (r1.x !== r2.x || r1.y !== r2.y || r1.width !== r2.width || r1.height !== r2.height) {
    return { ok: false, failed: "stable" };
  }
  if (opts.checkEnabled !== false) {
    const disabled =
      (el as HTMLButtonElement).disabled === true ||
      el.getAttribute("aria-disabled") === "true" ||
      !!el.closest("fieldset[disabled]");
    if (disabled) return { ok: false, failed: "enabled" };
  }
  const center = { x: Math.round(r2.left + r2.width / 2), y: Math.round(r2.top + r2.height / 2) };
  if (opts.checkHit !== false && r2.width > 0 && r2.height > 0) {
    const hit = document.elementFromPoint(center.x, center.y);
    const receives = !!hit && (hit === el || el.contains(hit));
    if (!receives) {
      // <label> for the target input also receives the click.
      const lbl = hit?.closest("label");
      const forTarget = lbl && ((lbl as HTMLLabelElement).control === el);
      if (!forTarget) return { ok: false, failed: "receives-events", coveredBy: describe(hit), center };
    }
  }
  return { ok: true, center };
}

// ── Assertion state (E2) ────────────────────────────────────────────────────

export interface ElementState {
  exists: boolean;
  visible: boolean;
  text: string;
  value: string;
  checked: boolean;
  enabled: boolean;
}

export function readState(marker: string): ElementState {
  const el = byMarker(marker);
  if (!el) return { exists: false, visible: false, text: "", value: "", checked: false, enabled: false };
  const input = el as HTMLInputElement;
  let value = "";
  if ("value" in input && typeof input.value === "string") value = input.value;
  else if ((el as HTMLElement).isContentEditable) value = norm(el.textContent);
  const checked = input.checked === true || el.getAttribute("aria-checked") === "true" || el.getAttribute("aria-pressed") === "true";
  const enabled = !(input.disabled === true || el.getAttribute("aria-disabled") === "true" || !!el.closest("fieldset[disabled]"));
  return { exists: true, visible: isVisible(el), text: visibleText(el, 2000), value, checked, enabled };
}

export function countMatches(locator: Locator, onlyVisible = true): number {
  return queryAll(locator).filter((e) => !onlyVisible || isVisible(e)).length;
}

/** Visibility of a target where any locator matching a visible element counts. */
export function anyVisible(target: Target): boolean {
  return (target.locators || []).some((l) => {
    const hits = queryAll(l);
    return hits.length === 1 && isVisible(hits[0]);
  });
}

// ── Highlight (G3) ──────────────────────────────────────────────────────────

let highlightTimer: ReturnType<typeof setTimeout> | undefined;

export function clearHighlight(): void {
  document.querySelectorAll(`[${OVERLAY_ATTR}="highlight"]`).forEach((e) => e.remove());
}

export function highlightElements(els: Element[], color = "#4C6EF5", ms = 2500): void {
  clearHighlight();
  if (highlightTimer) clearTimeout(highlightTimer);
  for (const el of els.slice(0, 50)) {
    const r = el.getBoundingClientRect();
    const box = document.createElement("div");
    box.setAttribute(OVERLAY_ATTR, "highlight");
    Object.assign(box.style, {
      position: "fixed",
      left: `${r.left - 2}px`,
      top: `${r.top - 2}px`,
      width: `${r.width + 4}px`,
      height: `${r.height + 4}px`,
      border: `2px solid ${color}`,
      background: `${color}22`,
      borderRadius: "3px",
      zIndex: "2147483646",
      pointerEvents: "none",
    } as CSSStyleDeclaration);
    document.documentElement.appendChild(box);
  }
  if (els[0]) els[0].scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
  if (ms > 0) highlightTimer = setTimeout(clearHighlight, ms);
}

export function highlightLocator(locator: Locator): { count: number; visible: number; descriptions: string[] } {
  const hits = queryAll(locator);
  highlightElements(hits, hits.length === 1 ? "#40C057" : "#FA5252");
  return { count: hits.length, visible: hits.filter(isVisible).length, descriptions: hits.slice(0, 5).map(describe) };
}
