import type { BrowserContext, BrowserContextOptions, Frame, Page } from "playwright";
import { PAGE_BUNDLE } from "@m10/bea-core/page-bundle";
import { newContext, type BrowserName, type Viewport } from "../../lib/browsers.js";
import { MARKER_SELECTOR, type Driver, type PageConfig } from "./driver.js";

export class PlaywrightDriver implements Driver {
  readonly engine = "playwright" as const;
  private pages: Page[] = [];
  private frameChain: string[] = [];
  private dialogPolicy: "accept" | "dismiss" = "accept";

  private constructor(
    private readonly context: BrowserContext,
    private readonly cfg: PageConfig,
  ) {}

  static async create(
    browser: BrowserName,
    viewport: Viewport,
    cfg: PageConfig,
    storageState?: Exclude<BrowserContextOptions["storageState"], string>,
  ): Promise<PlaywrightDriver> {
    const context = await newContext(browser, viewport, storageState ? { storageState } : {});
    const d = new PlaywrightDriver(context, cfg);
    await context.addInitScript({ content: `${PAGE_BUNDLE};try{window.__m10.configure(${JSON.stringify(cfg)})}catch(e){}` });
    context.setDefaultTimeout(15_000);
    context.on("page", (p) => d.track(p));
    const page = await context.newPage();
    d.track(page);
    return d;
  }

  private track(page: Page): void {
    if (this.pages.includes(page)) return;
    this.pages.push(page);
    page.on("dialog", (dialog) => {
      const policy = this.dialogPolicy;
      this.dialogPolicy = "accept";
      void (policy === "dismiss" ? dialog.dismiss() : dialog.accept()).catch(() => undefined);
    });
    page.on("close", () => {
      this.pages = this.pages.filter((p) => p !== page);
    });
  }

  /** The most recently opened page that is still open (follows popups). */
  private get page(): Page {
    const p = this.pages[this.pages.length - 1];
    if (!p) throw new Error("Target page, context or browser has been closed");
    return p;
  }

  private async frame(): Promise<Frame> {
    let frame = this.page.mainFrame();
    for (const sel of this.frameChain) {
      const handle = await frame.waitForSelector(sel, { state: "attached", timeout: 5_000 });
      const child = await handle.contentFrame();
      if (!child) throw new Error(`iframe not found: ${sel}`);
      frame = child;
    }
    return frame;
  }

  async goto(url: string, timeoutMs: number): Promise<void> {
    await this.page.goto(url, { waitUntil: "load", timeout: timeoutMs });
  }

  async url(): Promise<string> {
    return this.page.url();
  }

  async title(): Promise<string> {
    return this.page.title();
  }

  async setFrames(chain: string[]): Promise<void> {
    this.frameChain = chain;
  }

  async call<T>(method: string, ...args: unknown[]): Promise<T> {
    const frame = await this.frame();
    const has = await frame.evaluate(() => !!(window as unknown as { __m10?: unknown }).__m10);
    if (!has) {
      await frame.evaluate(PAGE_BUNDLE);
      await frame.evaluate((cfg) => (window as unknown as { __m10: { configure(c: unknown): void } }).__m10.configure(cfg), this.cfg);
    }
    return (await frame.evaluate(
      ([m, a]) => {
        const api = (window as unknown as { __m10: Record<string, unknown> }).__m10;
        const parts = (m as string).split(".");
        let owner: Record<string, unknown> = api;
        for (let i = 0; i < parts.length - 1; i++) owner = owner[parts[i]] as Record<string, unknown>;
        const fn = owner[parts[parts.length - 1]] as (...x: unknown[]) => unknown;
        return fn.apply(owner, a as unknown[]);
      },
      [method, args] as const,
    )) as T;
  }

  private async locator(marker: string) {
    return (await this.frame()).locator(MARKER_SELECTOR(marker));
  }

  async click(marker: string, opts: { button?: "left" | "right"; clickCount?: number } = {}): Promise<void> {
    await (await this.locator(marker)).click({ button: opts.button ?? "left", clickCount: opts.clickCount ?? 1, timeout: 5_000 });
  }

  async hover(marker: string): Promise<void> {
    await (await this.locator(marker)).hover({ timeout: 5_000 });
  }

  async fill(marker: string, text: string): Promise<void> {
    await (await this.locator(marker)).fill(text, { timeout: 5_000 });
  }

  async press(marker: string | null, key: string): Promise<void> {
    if (marker) await (await this.locator(marker)).press(key, { timeout: 5_000 });
    else await this.page.keyboard.press(key);
  }

  async select(marker: string, values: string[]): Promise<void> {
    await (await this.locator(marker)).selectOption(values, { timeout: 5_000 });
  }

  async setChecked(marker: string, checked: boolean): Promise<void> {
    await (await this.locator(marker)).setChecked(checked, { timeout: 5_000 });
  }

  async scroll(marker: string | null, dy: number): Promise<void> {
    if (marker) await (await this.locator(marker)).scrollIntoViewIfNeeded({ timeout: 5_000 });
    else await this.page.mouse.wheel(0, dy);
  }

  setDialogPolicy(policy: "accept" | "dismiss"): void {
    this.dialogPolicy = policy;
  }

  async afterAction(): Promise<void> {
    // Popups are tracked via the context "page" event; give a just-opened window a moment to attach.
    await new Promise((r) => setTimeout(r, 50));
  }

  async waitForLoad(timeoutMs: number): Promise<void> {
    await this.page.waitForLoadState("load", { timeout: timeoutMs }).catch(() => undefined);
  }

  async screenshot(): Promise<Buffer> {
    return this.page.screenshot({ type: "png", scale: "css", timeout: 10_000 });
  }

  async close(): Promise<void> {
    await this.context.close().catch(() => undefined);
  }
}
