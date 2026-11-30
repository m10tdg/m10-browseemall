// Replay engine — the combined pipeline from the methodology catalogue (section 3):
//   1 Record data (locators, fingerprint, mutation hints) comes with each step
//   2 Wait:    DOM quiet + pending network (F2/F4), actionability before every action (F1)
//   3 Locate exactly: all recorded locators, agreement voting (B1)
//   4 Locate similar: similarity + visual overlap (B2/B3) — only after `healAfterMs`
//   5 Safety gate: threshold + margin + semantic checks (C1/C2), record-time data only (C4)
//   7 Assert: auto-retrying assertions whose expectations are never modified (C3/E1/E2)
//   8 Report: which locator found each element, suggestions for one-click repair (G1/G2),
//     failure classification (H1); flaky detection by re-execution is done by the worker (F6)
import {
  isAssertion,
  needsTarget,
  type ActionabilityResult,
  type FailureClass,
  type ResolveFail,
  type ResolveOk,
  type ResolveResult,
  type Step,
  type StepResult,
  type TextMatch,
} from "@m10/bea-core";
import type { TenantSettingsData } from "../../db/schema.js";
import { errorMessage } from "../../lib/errors.js";
import { isTransientError, type Driver } from "./driver.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface EngineHooks {
  onStep(result: StepResult, all: StepResult[]): Promise<void>;
  isCancelled(): Promise<boolean>;
  storeScreenshot(png: Buffer, label: string): Promise<string>;
}

export interface EngineResult {
  status: "passed" | "failed" | "cancelled";
  stepResults: StepResult[];
  failureClass?: FailureClass;
  error?: string;
}

class StepFailure extends Error {
  constructor(
    message: string,
    public failureClass: FailureClass,
    public extra: Partial<StepResult> = {},
  ) {
    super(message);
  }
}

function normalize(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function textMatches(actual: string, expected: string, mode: TextMatch = "contains"): boolean {
  const a = normalize(actual);
  const e = normalize(expected);
  if (mode === "equals") return a === e;
  if (mode === "regex") {
    try {
      return new RegExp(expected).test(actual);
    } catch {
      return false;
    }
  }
  return a.includes(e);
}

export function classifyError(err: unknown): FailureClass {
  const msg = errorMessage(err);
  if (/Target (page|closed)|browser has been closed|invalid session id|session deleted|disconnected|crash|ECONNREFUSED|ECONNRESET/i.test(msg)) return "browser_crash";
  if (/net::ERR_|NS_ERROR_|Navigation|page\.goto|timeout.*load|ERR_NAME_NOT_RESOLVED/i.test(msg)) return "navigation";
  return "script";
}

interface ElementState {
  exists: boolean;
  visible: boolean;
  text: string;
  value: string;
  checked: boolean;
  enabled: boolean;
}

export class ReplayEngine {
  private readonly run: TenantSettingsData["run"];
  private startUrl = "";

  constructor(
    private readonly driver: Driver,
    settings: TenantSettingsData,
    private readonly hooks: EngineHooks,
  ) {
    this.run = settings.run;
  }

  private async safeCall<T>(method: string, ...args: unknown[]): Promise<T | undefined> {
    try {
      return await this.driver.call<T>(method, ...args);
    } catch (err) {
      if (isTransientError(err)) return undefined;
      throw err;
    }
  }

  private async waitQuiet(timeoutMs = 3_000): Promise<void> {
    await this.safeCall("waitQuiet", 300, timeoutMs).catch(() => undefined);
  }

  /** Locate the step target, polling until `timeoutMs`; healing is enabled after `healAfterMs`. */
  private async resolve(step: Step, timeoutMs: number, opts: { requireVisible?: boolean } = {}): Promise<ResolveOk> {
    const start = Date.now();
    let last: ResolveFail = { status: "not_found", reason: "Element not found" };
    for (;;) {
      const elapsed = Date.now() - start;
      let r: ResolveResult | undefined;
      try {
        await this.driver.setFrames(step.target?.frames ?? []);
        r = await this.safeCall<ResolveResult>("resolve", step.target, step.type, {
          exactOnly: elapsed < Math.min(this.run.healAfterMs, timeoutMs / 2),
          requireVisible: opts.requireVisible,
        });
      } catch (err) {
        if (!/iframe not found|no such element|Unable to locate|waiting for locator|Timeout/i.test(errorMessage(err))) throw err;
        last = { status: "not_found", reason: `iframe not available: ${errorMessage(err).split("\n")[0]}` };
      }
      if (r?.status === "found") return r;
      if (r) last = r;
      if (Date.now() - start >= timeoutMs) break;
      await sleep(250);
    }
    const currentUrl = await this.driver.url().catch(() => "");
    const authRedirect = /(log-?in|sign-?in|signin|auth|session)/i.test(currentUrl) && !/(log-?in|sign-?in|signin|auth)/i.test(this.startUrl);
    if (authRedirect) {
      throw new StepFailure(`Element not found — the browser was redirected to ${currentUrl}. The login session may have expired; save a session state for this test.`, "authentication", {
        topCandidates: last.topCandidates,
      });
    }
    throw new StepFailure(last.reason, last.status === "rejected" ? "healing_rejected" : "locator", { topCandidates: last.topCandidates });
  }

  /** F1: attached, visible, stable, enabled, receives events. Returns false if the element was detached. */
  private async waitActionable(marker: string, timeoutMs: number, checkEnabled: boolean, checkHit: boolean): Promise<boolean> {
    const start = Date.now();
    let last: ActionabilityResult | undefined;
    for (;;) {
      last = await this.safeCall<ActionabilityResult>("actionability", marker, { checkEnabled, checkHit });
      if (last?.ok) return true;
      if (!last || last.failed === "attached") return false;
      if (Date.now() - start >= timeoutMs) break;
      await sleep(last.failed === "stable" ? 50 : 150);
    }
    const reason =
      last?.failed === "receives-events"
        ? `Element is covered by ${last.coveredBy} — an overlay, cookie banner or modal may be in the way`
        : last?.failed === "enabled"
          ? "Element stayed disabled"
          : last?.failed === "stable"
            ? "Element kept moving (animation did not finish)"
            : "Element is not visible";
    throw new StepFailure(reason, "timing");
  }

  private resultFrom(r: ResolveOk): Partial<StepResult> {
    return {
      via: r.via,
      locatorIndex: r.locatorIndex,
      score: r.score,
      agreement: r.agreement,
      warnings: r.warnings,
      suggested: r.suggested,
      suggestedFingerprint: r.suggestedFingerprint,
      topCandidates: r.topCandidates,
    };
  }

  private async performAction(step: Step, timeoutMs: number): Promise<Partial<StepResult>> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await this.resolve(step, timeoutMs);
      const checkHit = !["fill", "select", "press", "scroll", "upload"].includes(step.type);
      const checkEnabled = step.type !== "hover" && step.type !== "scroll";
      if (!(await this.waitActionable(r.marker, Math.min(timeoutMs, 8_000), checkEnabled, checkHit))) continue; // re-rendered: resolve again
      const d = this.driver;
      switch (step.type) {
        case "click":
          await d.click(r.marker);
          break;
        case "dblclick":
          await d.click(r.marker, { clickCount: 2 });
          break;
        case "rightclick":
          await d.click(r.marker, { button: "right" });
          break;
        case "hover":
          await d.hover(r.marker);
          break;
        case "fill":
          await d.fill(r.marker, step.value ?? "");
          break;
        case "press":
          await d.press(r.marker, step.value ?? "Enter");
          break;
        case "select":
          await d.select(r.marker, (step.value ?? "").split("\n"));
          break;
        case "check":
          await d.setChecked(r.marker, true);
          break;
        case "uncheck":
          await d.setChecked(r.marker, false);
          break;
        case "scroll":
          await d.scroll(r.marker, Number(step.value) || 0);
          break;
        case "upload":
          throw new StepFailure("File upload steps need files on the runner and are skipped", "script");
      }
      await this.safeCall("unmark").catch(() => undefined);
      return this.resultFrom(r);
    }
    throw new StepFailure("Element was re-rendered repeatedly and could not be acted on", "timing");
  }

  private async readState(step: Step, timeoutMs: number, requireVisible = true): Promise<{ state: ElementState; res: ResolveOk }> {
    const res = await this.resolve(step, timeoutMs, { requireVisible });
    const state = await this.safeCall<ElementState>("readState", res.marker);
    return { state: state ?? { exists: false, visible: false, text: "", value: "", checked: false, enabled: false }, res };
  }

  /** E2: retry an assertion until it holds or the assertion timeout elapses. C3: `expected` is read-only. */
  private async assert(step: Step): Promise<Partial<StepResult>> {
    const timeout = step.timeoutMs ?? this.run.assertionTimeoutMs;
    const exp = Object.freeze({ ...(step.expected ?? {}) });
    const start = Date.now();
    let actual = "";
    let resInfo: Partial<StepResult> = {};
    const deadline = () => Date.now() - start >= timeout;
    for (;;) {
      let ok = false;
      switch (step.type) {
        case "assertUrl":
          actual = await this.driver.url();
          ok = textMatches(actual, exp.text ?? "", exp.match ?? "equals");
          break;
        case "assertTitle":
          actual = await this.driver.title();
          ok = textMatches(actual, exp.text ?? "", exp.match ?? "equals");
          break;
        case "assertCount": {
          await this.driver.setFrames(step.target?.frames ?? []);
          const loc = step.target?.locators?.[0];
          const n = loc ? await this.safeCall<number>("count", loc, true) : 0;
          actual = String(n ?? 0);
          ok = n === exp.count;
          break;
        }
        case "assertHidden": {
          await this.driver.setFrames(step.target?.frames ?? []).catch(() => undefined);
          const visible = await this.safeCall<boolean>("anyVisible", step.target);
          ok = visible === false;
          actual = visible ? "visible" : "hidden";
          break;
        }
        default: {
          const remaining = Math.max(500, timeout - (Date.now() - start));
          const { state, res } = await this.readState(step, Math.min(remaining, this.run.stepTimeoutMs));
          resInfo = this.resultFrom(res);
          switch (step.type) {
            case "assertVisible":
              ok = state.visible;
              actual = state.visible ? "visible" : "hidden";
              break;
            case "assertText":
              actual = state.text || state.value;
              ok = textMatches(actual, exp.text ?? "", exp.match ?? "contains");
              break;
            case "assertValue":
              actual = state.value;
              ok = textMatches(actual, exp.text ?? "", exp.match ?? "equals");
              break;
            case "assertChecked":
              actual = String(state.checked);
              ok = state.checked === (exp.checked ?? true);
              break;
            case "assertEnabled":
              actual = String(state.enabled);
              ok = state.enabled === (exp.enabled ?? true);
              break;
          }
          await this.safeCall("unmark").catch(() => undefined);
        }
      }
      if (ok) return { ...resInfo, actual: actual.slice(0, 500) };
      if (deadline()) break;
      await sleep(200);
    }
    const expectedText =
      step.type === "assertCount"
        ? `${exp.count} element(s)`
        : step.type === "assertChecked"
          ? `checked = ${exp.checked ?? true}`
          : step.type === "assertEnabled"
            ? `enabled = ${exp.enabled ?? true}`
            : step.type === "assertVisible"
              ? "visible"
              : step.type === "assertHidden"
                ? "hidden"
                : `${exp.match ?? (step.type === "assertText" ? "contains" : "equals")} "${exp.text ?? ""}"`;
    throw new StepFailure(`Assertion failed: expected ${expectedText}, got "${actual.slice(0, 200)}"`, "assertion", { ...resInfo, actual: actual.slice(0, 500) });
  }

  private async postAction(step: Step, warnings: string[]): Promise<void> {
    await this.driver.afterAction();
    const hint = step.waitHint;
    if (hint?.urlChanged) await this.driver.waitForLoad(15_000);
    if (hint?.appeared?.length) {
      // F3: wait for the DOM changes observed after this action during recording (soft).
      const start = Date.now();
      let ok = false;
      while (Date.now() - start < 3_000) {
        ok = (await this.safeCall<boolean>("checkHint", hint).catch(() => false)) === true;
        if (ok) break;
        await sleep(150);
      }
      if (!ok) warnings.push(`Expected element(s) did not appear after this step: ${hint.appeared.join(", ")}`);
    }
    await this.waitQuiet(2_500);
  }

  private async executeStep(step: Step, index: number, steps: Step[]): Promise<Partial<StepResult>> {
    const timeout = step.timeoutMs ?? this.run.stepTimeoutMs;
    // Arm the dialog policy before the action that opens it (dialog steps are recorded after it).
    const next = steps[index + 1];
    this.driver.setDialogPolicy(next?.type === "dialog" && next.value === "dismiss" ? "dismiss" : "accept");
    switch (step.type) {
      case "navigate":
        try {
          await this.driver.goto(step.value ?? "", 60_000);
        } catch (err) {
          throw new StepFailure(`Navigation failed: ${errorMessage(err).split("\n")[0]}`, "navigation");
        }
        await this.waitQuiet();
        return {};
      case "wait":
        await sleep(Math.min(Number(step.value) || 1000, 60_000));
        return {};
      case "dialog":
        return {}; // handled when the preceding action opened the dialog
      case "screenshot": {
        const key = await this.hooks.storeScreenshot(await this.driver.screenshot(), `step-${index + 1}`);
        return { screenshotKey: key };
      }
      case "press":
        if (!step.target) {
          await this.driver.setFrames([]);
          await this.driver.press(null, step.value ?? "Enter");
          const warnings: string[] = [];
          await this.postAction(step, warnings);
          return { warnings };
        }
        break;
      case "scroll":
        if (!step.target) {
          await this.driver.scroll(null, Number(step.value) || 400);
          return {};
        }
        break;
    }
    if (isAssertion(step.type)) {
      await this.waitQuiet(2_000);
      return this.assert(step);
    }
    if (needsTarget(step.type) && !step.target?.locators?.length) throw new StepFailure("Step has no locator", "locator");
    await this.waitQuiet();
    const result = await this.performAction(step, timeout);
    const warnings = [...(result.warnings ?? [])];
    await this.postAction(step, warnings);
    return { ...result, warnings };
  }

  async execute(test: { startUrl: string; steps: Step[] }): Promise<EngineResult> {
    this.startUrl = test.startUrl;
    const results: StepResult[] = [];
    const steps = test.steps;
    try {
      await this.driver.goto(test.startUrl, 60_000);
      await this.waitQuiet();
    } catch (err) {
      return { status: "failed", stepResults: results, failureClass: classifyError(err) === "browser_crash" ? "browser_crash" : "navigation", error: `Could not open ${test.startUrl}: ${errorMessage(err).split("\n")[0]}` };
    }

    for (let i = 0; i < steps.length; i++) {
      if (await this.hooks.isCancelled()) return { status: "cancelled", stepResults: results };
      const step = steps[i];
      const started = Date.now();
      const base: StepResult = { stepId: step.id, index: i, type: step.type, status: "passed", durationMs: 0, warnings: [] };
      try {
        const extra = await this.executeStep(step, i, steps);
        const r: StepResult = { ...base, ...extra, warnings: extra.warnings ?? [], durationMs: Date.now() - started };
        if (r.via && r.via !== "primary") r.status = "healed";
        results.push(r);
        await this.hooks.onStep(r, results);
      } catch (err) {
        const failure =
          err instanceof StepFailure ? err : new StepFailure(errorMessage(err).split("\n")[0], classifyError(err));
        const r: StepResult = {
          ...base,
          ...failure.extra,
          warnings: failure.extra.warnings ?? [],
          status: step.optional ? "skipped" : "failed",
          message: failure.message,
          failureClass: failure.failureClass,
          durationMs: Date.now() - started,
        };
        if (failure.failureClass !== "browser_crash") {
          try {
            r.screenshotKey = await this.hooks.storeScreenshot(await this.driver.screenshot(), `failure-step-${i + 1}`);
          } catch {
            /* screenshot not possible */
          }
        }
        results.push(r);
        await this.hooks.onStep(r, results);
        if (!step.optional) {
          return { status: "failed", stepResults: results, failureClass: failure.failureClass, error: `Step ${i + 1} (${step.type}): ${failure.message}` };
        }
      }
    }
    return { status: "passed", stepResults: results };
  }
}
