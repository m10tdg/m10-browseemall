// In-page recorder. Captures user actions as steps with ranked locators (A1–A5),
// fingerprints (A6) and post-action mutation hints (F3). Supports an assertion
// mode (Plan item 1) and a pick mode for the step editor (G3).
import type { AssertionType, MutationHint, Step, Target } from "../types.js";
import { DEFAULT_TEST_ID_ATTRIBUTES } from "../types.js";
import { OVERLAY_ATTR, isOverlay, isVisible, norm, randomId, visibleText } from "./dom.js";
import { captureFingerprint } from "./fingerprint.js";
import { cssFor, generateLocators, groupCssFor, queryAll } from "./locators.js";
import { clearHighlight, highlightElements } from "./runtime.js";

export type RecorderMode = "record" | "pick" | AssertionType | "paused";

export type RecorderMessage =
  | { type: "step"; step: Step }
  | { type: "stepUpdate"; stepId: string; patch: Partial<Step> }
  | { type: "remove"; stepIds: string[] }
  | { type: "picked"; target: Target; description: string }
  | { type: "mode"; mode: RecorderMode }
  | { type: "stop" };

export interface RecorderOptions {
  testIdAttributes?: string[];
  toolbar?: boolean;
  initialMode?: RecorderMode;
}

declare global {
  interface Window {
    __m10Binding?: (msg: RecorderMessage) => void;
  }
}

let attrs: string[] = DEFAULT_TEST_ID_ATTRIBUTES;
let mode: RecorderMode = "paused";
/** Mode to return to after a one-shot pick/assert selection. */
let returnMode: RecorderMode = "record";
let started = false;
let toolbarEl: HTMLElement | null = null;

let lastStep: Step | null = null;
let lastStepEl: Element | null = null;
const recentClicks: { id: string; el: Element; at: number }[] = [];
let pendingPointer: { el: Element; target: Target } | null = null;

function emit(msg: RecorderMessage): void {
  try {
    if (typeof window.__m10Binding === "function") {
      window.__m10Binding(msg);
      return;
    }
  } catch {
    /* binding not available in this frame */
  }
  window.postMessage({ __m10Recorder: msg }, "*");
}

export function targetFor(el: Element): Target {
  return {
    locators: generateLocators(el, attrs),
    fingerprint: captureFingerprint(el, attrs),
  };
}

function emitStep(step: Omit<Step, "id">, el: Element | null): Step {
  const full: Step = { id: randomId(), ...step };
  emit({ type: "step", step: full });
  lastStep = full;
  lastStepEl = el;
  if (el && step.type !== "fill" && !step.type.startsWith("assert")) observeAfter(full);
  return full;
}

// ── F3: observe DOM mutations that follow an action ─────────────────────────

function observeAfter(step: Step): void {
  const startUrl = location.href;
  const added = new Set<Element>();
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      r.addedNodes.forEach((n) => {
        if (n.nodeType === 1 && !isOverlay(n as Element)) added.add(n as Element);
      });
    }
  });
  try {
    mo.observe(document.documentElement, { childList: true, subtree: true });
  } catch {
    return;
  }
  setTimeout(() => {
    mo.disconnect();
    const hint: MutationHint = {};
    if (location.href !== startUrl) hint.urlChanged = true;
    const appeared: string[] = [];
    for (const el of added) {
      if (appeared.length >= 3) break;
      if (!el.isConnected || !isVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width * rect.height < 100) continue;
      const css = cssFor(el, attrs);
      if (!css.startsWith("html >") && !css.includes(":nth-of-type")) appeared.push(css);
    }
    if (appeared.length) hint.appeared = appeared;
    if (hint.appeared || hint.urlChanged) emit({ type: "stepUpdate", stepId: step.id, patch: { waitHint: hint } });
  }, 1200);
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function isTextField(el: Element): boolean {
  if (el.tagName === "TEXTAREA") return true;
  if ((el as HTMLElement).isContentEditable) return true;
  if (el.tagName !== "INPUT") return false;
  const t = ((el as HTMLInputElement).type || "text").toLowerCase();
  return !["button", "submit", "reset", "checkbox", "radio", "file", "image", "range", "color"].includes(t);
}

function isToggle(el: Element): boolean {
  return el.tagName === "INPUT" && ["checkbox", "radio"].includes(((el as HTMLInputElement).type || "").toLowerCase());
}

/** Make clicks on inner spans/icons of a button/link record the interactive element. */
function retarget(el: Element): Element {
  const interactive = el.closest("a[href],button,[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[role=checkbox],[role=switch],label,summary,input,select,textarea");
  return interactive ?? el;
}

function eventElement(e: Event): Element | null {
  const path = e.composedPath ? e.composedPath() : [];
  const first = (path[0] as Element) || (e.target as Element);
  if (!first || first.nodeType !== 1) return null;
  if (isOverlay(first)) return null;
  return first;
}

let fillTimer: ReturnType<typeof setTimeout> | undefined;
let pendingFill: { el: Element; target: Target } | null = null;

function flushFill(): void {
  if (!pendingFill) return;
  const { el, target } = pendingFill;
  pendingFill = null;
  if (fillTimer) clearTimeout(fillTimer);
  const value = (el as HTMLInputElement).value ?? norm(el.textContent);
  if (lastStep && lastStep.type === "fill" && lastStepEl === el) {
    lastStep.value = value;
    emit({ type: "stepUpdate", stepId: lastStep.id, patch: { value } });
    return;
  }
  emitStep({ type: "fill", target, value }, el);
}

// ── Assertion / pick mode ───────────────────────────────────────────────────

function createAssertion(type: AssertionType, el: Element): void {
  const target = targetFor(el);
  const input = el as HTMLInputElement;
  switch (type) {
    case "assertText": {
      const text = visibleText(el, 200) || input.value || "";
      emitStep({ type, target, expected: { text, match: "contains" } }, el);
      break;
    }
    case "assertValue":
      emitStep({ type, target, expected: { text: input.value ?? "", match: "equals" } }, el);
      break;
    case "assertChecked":
      emitStep({ type, target, expected: { checked: input.checked === true || el.getAttribute("aria-checked") === "true" } }, el);
      break;
    case "assertEnabled":
      emitStep({ type, target, expected: { enabled: !(input.disabled === true || el.getAttribute("aria-disabled") === "true") } }, el);
      break;
    case "assertCount": {
      const css = groupCssFor(el, attrs);
      const count = queryAll({ kind: "css", value: css }).filter(isVisible).length;
      emitStep({ type, target: { locators: [{ kind: "css", value: css }], fingerprint: target.fingerprint }, expected: { count } }, el);
      break;
    }
    case "assertUrl":
      emitStep({ type, expected: { text: location.href, match: "equals" } }, null);
      break;
    case "assertTitle":
      emitStep({ type, expected: { text: document.title, match: "equals" } }, null);
      break;
    default:
      emitStep({ type, target }, el);
  }
}

function inSelectionMode(): boolean {
  return mode === "pick" || mode.startsWith("assert");
}

function onSelectionEvent(e: Event): void {
  if (!inSelectionMode()) return;
  const el = eventElement(e);
  if (!el) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (e.type !== "click") return;
  clearHighlight();
  const picked = mode === "pick" ? el : retargetForAssertion(el);
  if (mode === "pick") {
    emit({ type: "picked", target: targetFor(picked), description: picked.tagName.toLowerCase() });
  } else {
    createAssertion(mode as AssertionType, picked);
  }
  setMode(returnMode);
}

function retargetForAssertion(el: Element): Element {
  if (mode === "assertValue" || mode === "assertChecked" || mode === "assertEnabled") return retarget(el);
  return el;
}

let lastHover: Element | null = null;
function onHover(e: MouseEvent): void {
  if (!inSelectionMode()) return;
  const el = eventElement(e);
  if (!el || el === lastHover) return;
  lastHover = el;
  highlightElements([retargetForAssertion(el)], mode === "pick" ? "#7048E8" : "#2F9E44", 0);
}

// ── Event handlers ──────────────────────────────────────────────────────────

function onPointerDown(e: PointerEvent): void {
  if (mode !== "record") return;
  const raw = eventElement(e);
  if (!raw) return;
  const el = retarget(raw);
  // Capture locators before the click handlers mutate the DOM.
  pendingPointer = { el, target: targetFor(el) };
}

function onClick(e: MouseEvent): void {
  if (mode !== "record" || !e.isTrusted) return;
  const raw = eventElement(e);
  if (!raw) return;
  const el = retarget(raw);
  if (isToggle(el) || (el.tagName === "LABEL" && (el as HTMLLabelElement).control && isToggle((el as HTMLLabelElement).control!))) return;
  if (isTextField(el) || el.tagName === "SELECT" || el.tagName === "OPTION") return;
  if (el.tagName === "INPUT" && (el as HTMLInputElement).type === "file") return;
  flushFill();
  const target = pendingPointer && pendingPointer.el === el ? pendingPointer.target : targetFor(el);
  pendingPointer = null;
  const step = emitStep({ type: e.button === 2 ? "rightclick" : "click", target }, el);
  recentClicks.push({ id: step.id, el, at: Date.now() });
  while (recentClicks.length > 2) recentClicks.shift();
}

function onDblClick(e: MouseEvent): void {
  if (mode !== "record" || !e.isTrusted) return;
  const raw = eventElement(e);
  if (!raw) return;
  const el = retarget(raw);
  if (isTextField(el)) return;
  const now = Date.now();
  const toRemove = recentClicks.filter((c) => c.el === el && now - c.at < 800).map((c) => c.id);
  if (toRemove.length) emit({ type: "remove", stepIds: toRemove });
  recentClicks.length = 0;
  emitStep({ type: "dblclick", target: targetFor(el) }, el);
}

function onContextMenu(e: MouseEvent): void {
  if (mode !== "record" || !e.isTrusted) return;
  const raw = eventElement(e);
  if (!raw) return;
  flushFill();
  const el = retarget(raw);
  emitStep({ type: "rightclick", target: targetFor(el) }, el);
}

function onInput(e: Event): void {
  if (mode !== "record" || !e.isTrusted) return;
  const el = eventElement(e);
  if (!el || !isTextField(el)) return;
  if (!pendingFill || pendingFill.el !== el) {
    flushFill();
    pendingFill = { el, target: targetFor(el) };
  }
  if (fillTimer) clearTimeout(fillTimer);
  fillTimer = setTimeout(flushFill, 800);
}

function onChange(e: Event): void {
  if (mode !== "record") return;
  const el = eventElement(e);
  if (!el) return;
  if (isTextField(el)) {
    if (pendingFill?.el === el) flushFill();
    return;
  }
  flushFill();
  if (el.tagName === "SELECT") {
    const sel = el as HTMLSelectElement;
    const values = Array.from(sel.selectedOptions).map((o) => o.value);
    emitStep({ type: "select", target: targetFor(el), value: values.join("\n") }, el);
  } else if (isToggle(el)) {
    const checked = (el as HTMLInputElement).checked;
    emitStep({ type: checked ? "check" : "uncheck", target: targetFor(el) }, el);
  } else if (el.tagName === "INPUT" && (el as HTMLInputElement).type === "file") {
    const files = Array.from((el as HTMLInputElement).files ?? []).map((f) => f.name);
    emitStep({ type: "upload", target: targetFor(el), value: files.join("\n"), optional: true }, el);
  }
}

const RECORDED_KEYS = new Set(["Enter", "Escape", "Tab"]);
const NAV_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End"]);

function onKeyDown(e: KeyboardEvent): void {
  if (mode !== "record" || !e.isTrusted) return;
  const el = eventElement(e);
  const inText = !!el && isTextField(el);
  if (!RECORDED_KEYS.has(e.key) && !(NAV_KEYS.has(e.key) && !inText)) return;
  flushFill();
  const focus = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
  const step: Omit<Step, "id"> = { type: "press", value: e.key };
  if (focus && !isOverlay(focus)) step.target = targetFor(focus);
  emitStep(step, focus);
}

function onBlur(e: FocusEvent): void {
  const el = eventElement(e);
  if (el && pendingFill?.el === el) flushFill();
}

// ── Toolbar (extension mode) ────────────────────────────────────────────────

const TOOLBAR_ACTIONS: { mode: RecorderMode | "stop"; label: string }[] = [
  { mode: "assertText", label: "Text contains" },
  { mode: "assertVisible", label: "Visible" },
  { mode: "assertHidden", label: "Hidden" },
  { mode: "assertValue", label: "Value is" },
  { mode: "assertChecked", label: "Checked" },
  { mode: "assertEnabled", label: "Enabled" },
  { mode: "assertCount", label: "Element count" },
  { mode: "assertUrl", label: "URL is" },
  { mode: "assertTitle", label: "Title is" },
  { mode: "stop", label: "Stop recording" },
];

function mountToolbar(): void {
  if (toolbarEl || !document.body) return;
  const host = document.createElement("div");
  host.setAttribute(OVERLAY_ATTR, "toolbar");
  host.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:2147483647;";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>
      .box{font:12px/1.4 Inter,Arial,sans-serif;background:#fff;border:1px solid #E5E7EB;border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.15);width:200px;overflow:hidden}
      .hd{display:flex;align-items:center;gap:6px;padding:8px 10px;background:#FA5252;color:#fff;font-weight:600}
      .dot{width:8px;height:8px;border-radius:50%;background:#fff;animation:p 1s infinite alternate}
      @keyframes p{to{opacity:.3}}
      .lbl{padding:6px 10px 2px;color:#6B7280;font-size:11px;text-transform:uppercase}
      button{display:block;width:100%;text-align:left;border:0;background:none;padding:6px 10px;cursor:pointer;color:#111827}
      button:hover{background:#EEF2FF}
      button.active{background:#4C6EF5;color:#fff}
      button.stop{color:#E03131;border-top:1px solid #F1F3F5}
    </style>
    <div class="box"><div class="hd"><span class="dot"></span><span>M10 Recording</span></div>
    <div class="lbl">Assert</div><div class="list"></div></div>`;
  const list = root.querySelector(".list")!;
  for (const a of TOOLBAR_ACTIONS) {
    const b = document.createElement("button");
    b.textContent = a.label;
    b.dataset.mode = a.mode;
    if (a.mode === "stop") b.className = "stop";
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (a.mode === "stop") {
        emit({ type: "stop" });
        stopRecorder();
      } else if (a.mode === "assertUrl" || a.mode === "assertTitle") {
        createAssertion(a.mode, document.documentElement);
      } else {
        setMode(mode === a.mode ? returnMode : (a.mode as RecorderMode));
      }
    });
    list.appendChild(b);
  }
  document.body.appendChild(host);
  toolbarEl = host;
}

function refreshToolbar(): void {
  if (!toolbarEl?.shadowRoot) return;
  toolbarEl.shadowRoot.querySelectorAll("button").forEach((b) => {
    b.classList.toggle("active", b.dataset.mode === mode);
  });
}

// ── Public API ──────────────────────────────────────────────────────────────

export function setMode(next: RecorderMode): void {
  if (next !== "pick" && !next.startsWith("assert")) clearHighlight();
  if (next === "assertUrl" || next === "assertTitle") {
    createAssertion(next, document.documentElement);
    return;
  }
  const selecting = next === "pick" || next.startsWith("assert");
  if (selecting && !inSelectionMode()) returnMode = mode;
  lastHover = null;
  mode = next;
  refreshToolbar();
  emit({ type: "mode", mode });
}

export function getMode(): RecorderMode {
  return mode;
}

export function startRecorder(opts: RecorderOptions = {}): void {
  attrs = [...(opts.testIdAttributes ?? []), ...DEFAULT_TEST_ID_ATTRIBUTES.filter((a) => !(opts.testIdAttributes ?? []).includes(a))];
  mode = opts.initialMode ?? "record";
  if (started) return;
  started = true;
  const opt = { capture: true };
  window.addEventListener("pointerdown", onPointerDown as EventListener, opt);
  window.addEventListener("click", onClick as EventListener, opt);
  window.addEventListener("dblclick", onDblClick as EventListener, opt);
  window.addEventListener("contextmenu", onContextMenu as EventListener, opt);
  window.addEventListener("input", onInput, opt);
  window.addEventListener("change", onChange, opt);
  window.addEventListener("keydown", onKeyDown as EventListener, opt);
  window.addEventListener("blur", onBlur as EventListener, opt);
  for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    window.addEventListener(t, onSelectionEvent, opt);
  }
  window.addEventListener("mousemove", onHover as EventListener, opt);
  window.addEventListener("beforeunload", flushFill);
  if (opts.toolbar && window.top === window) {
    if (document.body) mountToolbar();
    else document.addEventListener("DOMContentLoaded", mountToolbar, { once: true });
  }
}

export function stopRecorder(): void {
  flushFill();
  mode = "paused";
  clearHighlight();
  toolbarEl?.remove();
  toolbarEl = null;
}
