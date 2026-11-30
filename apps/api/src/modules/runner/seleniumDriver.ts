// Remote WebDriver driver for Selenium Grid 4. The same in-page runtime is injected with
// executeScript; W3C "Execute Script" awaits returned promises, so async checks work unchanged.
import { PAGE_BUNDLE } from "@m10/bea-core/page-bundle";
import { Builder, By, Capabilities, Key, type WebDriver } from "selenium-webdriver";
import { Select } from "selenium-webdriver/lib/select.js";
import type { BrowserName, Viewport } from "../../lib/browsers.js";
import { MARKER_SELECTOR, type Driver, type PageConfig } from "./driver.js";

const GRID_BROWSER: Record<BrowserName, string> = {
  chrome: "chrome",
  firefox: "firefox",
  edge: "MicrosoftEdge",
  safari: "safari",
};

const KEYS: Record<string, string> = {
  Enter: Key.ENTER,
  Escape: Key.ESCAPE,
  Tab: Key.TAB,
  ArrowUp: Key.ARROW_UP,
  ArrowDown: Key.ARROW_DOWN,
  ArrowLeft: Key.ARROW_LEFT,
  ArrowRight: Key.ARROW_RIGHT,
  PageUp: Key.PAGE_UP,
  PageDown: Key.PAGE_DOWN,
  Home: Key.HOME,
  End: Key.END,
  Backspace: Key.BACK_SPACE,
  Delete: Key.DELETE,
  Space: Key.SPACE,
};

export class SeleniumDriver implements Driver {
  readonly engine = "grid" as const;
  private frameChain: string[] = [];
  private dialogPolicy: "accept" | "dismiss" = "accept";
  private handles: string[] = [];

  private constructor(
    private readonly driver: WebDriver,
    private readonly cfg: PageConfig,
  ) {}

  static async create(gridUrl: string, browser: BrowserName, viewport: Viewport, cfg: PageConfig): Promise<SeleniumDriver> {
    const caps = new Capabilities();
    caps.setBrowserName(GRID_BROWSER[browser]);
    caps.set("unhandledPromptBehavior", "ignore");
    caps.set("se:name", "M10 BrowseEmAll replay");
    const driver = await new Builder().usingServer(gridUrl).withCapabilities(caps).build();
    await driver.manage().setTimeouts({ pageLoad: 60_000, script: 30_000, implicit: 0 });
    // Window size includes browser chrome; aim for the requested viewport.
    await driver.manage().window().setRect({ width: viewport.width, height: viewport.height + 120 }).catch(() => undefined);
    const d = new SeleniumDriver(driver, cfg);
    d.handles = await driver.getAllWindowHandles();
    return d;
  }

  async goto(url: string, timeoutMs: number): Promise<void> {
    await this.driver.manage().setTimeouts({ pageLoad: timeoutMs });
    await this.driver.get(url);
  }

  async url(): Promise<string> {
    return this.driver.getCurrentUrl();
  }

  async title(): Promise<string> {
    return this.driver.getTitle();
  }

  async setFrames(chain: string[]): Promise<void> {
    this.frameChain = chain;
    await this.driver.switchTo().defaultContent();
    for (const sel of chain) {
      const el = await this.driver.findElement(By.css(sel));
      await this.driver.switchTo().frame(el);
    }
  }

  async call<T>(method: string, ...args: unknown[]): Promise<T> {
    const has = (await this.driver.executeScript("return !!window.__m10")) as boolean;
    if (!has) {
      await this.driver.executeScript(`${PAGE_BUNDLE};window.__m10.configure(arguments[0]);return true;`, this.cfg);
    }
    const result = await this.driver.executeScript(
      `var parts = arguments[0].split("."); var owner = window.__m10;
       for (var i = 0; i < parts.length - 1; i++) owner = owner[parts[i]];
       return owner[parts[parts.length - 1]].apply(owner, arguments[1]);`,
      method,
      args,
    );
    return result as T;
  }

  private el(marker: string) {
    return this.driver.findElement(By.css(MARKER_SELECTOR(marker)));
  }

  async click(marker: string, opts: { button?: "left" | "right"; clickCount?: number } = {}): Promise<void> {
    const el = await this.el(marker);
    if (opts.button === "right") await this.driver.actions().contextClick(el).perform();
    else if ((opts.clickCount ?? 1) > 1) await this.driver.actions().doubleClick(el).perform();
    else await el.click();
  }

  async hover(marker: string): Promise<void> {
    await this.driver.actions().move({ origin: await this.el(marker) }).perform();
  }

  async fill(marker: string, text: string): Promise<void> {
    const el = await this.el(marker);
    const editable = await this.driver.executeScript("return arguments[0].isContentEditable === true", el);
    if (editable) {
      await this.driver.executeScript("arguments[0].textContent = ''", el);
    } else {
      await el.clear();
    }
    if (text) await el.sendKeys(text);
  }

  async press(marker: string | null, key: string): Promise<void> {
    const k = KEYS[key] ?? key;
    if (marker) await (await this.el(marker)).sendKeys(k);
    else await this.driver.actions().sendKeys(k).perform();
  }

  async select(marker: string, values: string[]): Promise<void> {
    const sel = new Select(await this.el(marker));
    // Match Playwright's selectOption: an option's value first, then its visible label
    // (options written as <option>pro</option> have no value attribute to match).
    for (const v of values) {
      try {
        await sel.selectByValue(v);
      } catch {
        await sel.selectByVisibleText(v);
      }
    }
  }

  async setChecked(marker: string, checked: boolean): Promise<void> {
    const el = await this.el(marker);
    if ((await el.isSelected()) !== checked) await el.click();
  }

  async scroll(marker: string | null, dy: number): Promise<void> {
    if (marker) await this.driver.executeScript("arguments[0].scrollIntoView({block:'center'})", await this.el(marker));
    else await this.driver.executeScript("window.scrollBy(0, arguments[0])", dy);
  }

  setDialogPolicy(policy: "accept" | "dismiss"): void {
    this.dialogPolicy = policy;
  }

  async afterAction(): Promise<void> {
    try {
      const alert = await this.driver.switchTo().alert();
      if (this.dialogPolicy === "dismiss") await alert.dismiss();
      else await alert.accept();
      this.dialogPolicy = "accept";
    } catch {
      /* no alert open */
    }
    const handles = await this.driver.getAllWindowHandles().catch(() => this.handles);
    const opened = handles.filter((h) => !this.handles.includes(h));
    if (opened.length) {
      await this.driver.switchTo().window(opened[opened.length - 1]);
      this.frameChain = [];
    } else if (handles.length < this.handles.length) {
      await this.driver.switchTo().window(handles[handles.length - 1]);
      this.frameChain = [];
    }
    this.handles = handles;
  }

  async waitForLoad(timeoutMs: number): Promise<void> {
    await this.driver
      .wait(async () => (await this.driver.executeScript("return document.readyState")) === "complete", timeoutMs)
      .catch(() => undefined);
  }

  async screenshot(): Promise<Buffer> {
    await this.driver.switchTo().defaultContent().catch(() => undefined);
    const b64 = await this.driver.takeScreenshot();
    if (this.frameChain.length) await this.setFrames(this.frameChain).catch(() => undefined);
    return Buffer.from(b64, "base64");
  }

  async close(): Promise<void> {
    await this.driver.quit().catch(() => undefined);
  }
}
