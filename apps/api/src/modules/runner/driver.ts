// Driver abstraction so the same replay pipeline runs on Playwright (local engines)
// and on Selenium Grid (remote WebDriver). Element resolution, healing and actionability
// run inside the page (window.__m10); drivers only locate the marked element and act on it.
import type { HealingSettings } from "@m10/bea-core";

export const MARKER_SELECTOR = (marker: string) => `[data-m10-target="${marker}"]`;

export interface PageConfig {
  testIdAttributes: string[];
  healing: HealingSettings;
}

export interface Driver {
  readonly engine: "playwright" | "grid";
  goto(url: string, timeoutMs: number): Promise<void>;
  url(): Promise<string>;
  title(): Promise<string>;
  /** Selects the iframe chain (CSS selectors from the top document) for subsequent calls. */
  setFrames(chain: string[]): Promise<void>;
  /** Calls `window.__m10.<method>(...args)` in the current frame (installing the runtime if needed). */
  call<T>(method: string, ...args: unknown[]): Promise<T>;
  click(marker: string, opts?: { button?: "left" | "right"; clickCount?: number }): Promise<void>;
  hover(marker: string): Promise<void>;
  fill(marker: string, text: string): Promise<void>;
  press(marker: string | null, key: string): Promise<void>;
  select(marker: string, values: string[]): Promise<void>;
  setChecked(marker: string, checked: boolean): Promise<void>;
  scroll(marker: string | null, dy: number): Promise<void>;
  /** What to do with the next JavaScript dialog (default: accept). */
  setDialogPolicy(policy: "accept" | "dismiss"): void;
  /** Called after each action: handle dialogs and follow newly opened windows. */
  afterAction(): Promise<void>;
  waitForLoad(timeoutMs: number): Promise<void>;
  screenshot(): Promise<Buffer>;
  close(): Promise<void>;
}

/** Normalizes driver errors that mean "the page is navigating, try again". */
export function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Execution context was destroyed|navigation|Cannot find context|detached|JavaScript error.*__m10|stale element|frame was detached|Target page, context or browser has been closed.*navigat|is not defined/i.test(
    msg,
  );
}
