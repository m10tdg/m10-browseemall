// Shared Playwright browser instances (one per engine/channel); each session or job gets its own
// isolated BrowserContext. Maps the product's browser names to Playwright engines.
import { chromium, firefox, webkit, type Browser, type BrowserContext, type BrowserContextOptions } from "playwright";
import { config } from "../config.js";
import { badRequest } from "./errors.js";

export const BROWSERS = ["chrome", "firefox", "safari", "edge"] as const;
export type BrowserName = (typeof BROWSERS)[number];

export function isBrowserName(v: string): v is BrowserName {
  return (BROWSERS as readonly string[]).includes(v);
}

interface EngineSpec {
  type: typeof chromium;
  channel?: string;
  label: string;
}

function spec(name: BrowserName): EngineSpec {
  switch (name) {
    case "chrome":
      return { type: chromium, channel: config.CHROME_CHANNEL || undefined, label: config.CHROME_CHANNEL ? "Google Chrome" : "Chromium" };
    case "edge":
      if (!config.EDGE_CHANNEL) throw badRequest("Edge is not enabled on this server");
      return { type: chromium, channel: config.EDGE_CHANNEL, label: "Microsoft Edge" };
    case "firefox":
      return { type: firefox, label: "Firefox" };
    case "safari":
      return { type: webkit, label: "Safari (WebKit)" };
  }
}

const launching = new Map<BrowserName, Promise<Browser>>();

export async function getBrowser(name: BrowserName): Promise<Browser> {
  const existing = launching.get(name);
  if (existing) {
    const b = await existing.catch(() => null);
    if (b && b.isConnected()) return b;
    launching.delete(name);
  }
  const s = spec(name);
  const p = s.type.launch({
    headless: config.HEADLESS,
    channel: s.channel,
    args: s.type === chromium ? ["--disable-dev-shm-usage", "--no-first-run", "--disable-features=Translate"] : [],
  });
  launching.set(name, p);
  try {
    const browser = await p;
    browser.on("disconnected", () => {
      if (launching.get(name) === p) launching.delete(name);
    });
    return browser;
  } catch (err) {
    launching.delete(name);
    const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
    throw badRequest(`${s.label} is not available on this server: ${msg}`);
  }
}

export interface Viewport {
  width: number;
  height: number;
}

/** Context options for a viewport; small widths get mobile emulation (touch, DPR, mobile UA where supported). */
export function contextOptions(name: BrowserName, vp: Viewport, extra: BrowserContextOptions = {}): BrowserContextOptions {
  const mobile = vp.width <= 820;
  const opts: BrowserContextOptions = {
    viewport: { width: vp.width, height: vp.height },
    ignoreHTTPSErrors: true,
    ...extra,
  };
  if (mobile) {
    opts.hasTouch = true;
    opts.deviceScaleFactor = 2;
    if (name !== "firefox") opts.isMobile = true;
  }
  return opts;
}

export async function newContext(name: BrowserName, vp: Viewport, extra: BrowserContextOptions = {}): Promise<BrowserContext> {
  const browser = await getBrowser(name);
  return browser.newContext(contextOptions(name, vp, extra));
}

export interface BrowserInfo {
  name: BrowserName;
  label: string;
  available: boolean;
  version?: string;
  error?: string;
}

let infoCache: { at: number; list: BrowserInfo[] } | null = null;

export async function browserInfo(): Promise<BrowserInfo[]> {
  if (infoCache && Date.now() - infoCache.at < 10 * 60_000) return infoCache.list;
  const list: BrowserInfo[] = [];
  for (const name of BROWSERS) {
    try {
      const b = await getBrowser(name);
      list.push({ name, label: spec(name).label, available: true, version: b.version() });
    } catch (err) {
      let label: string = name;
      try {
        label = spec(name).label;
      } catch {
        /* disabled */
      }
      list.push({ name, label, available: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  infoCache = { at: Date.now(), list };
  return list;
}

export async function closeAllBrowsers(): Promise<void> {
  const all = Array.from(launching.values());
  launching.clear();
  await Promise.all(all.map((p) => p.then((b) => b.close()).catch(() => undefined)));
}

export function parseResolution(value: string): Viewport {
  const m = /^(\d{2,4})x(\d{2,4})$/.exec(value.trim());
  if (!m) throw badRequest(`Invalid resolution "${value}" (expected WIDTHxHEIGHT)`);
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (width < 240 || height < 240 || width > 3840 || height > 2400) throw badRequest("Resolution out of range (240–3840 × 240–2400)");
  return { width, height };
}
