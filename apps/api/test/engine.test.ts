// Replay-engine integration test: real Chromium via Playwright against local fixture pages.
// Records targets on v1 of a page, then replays against changed versions to check
// primary / backup / similarity resolution, safe-healing rejection and assertion protection.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import { PAGE_BUNDLE } from "@m10/bea-core/page-bundle";
import type { Step, StepResult, Target } from "@m10/bea-core";
import { DEFAULT_SETTINGS } from "../src/lib/settings.js";
import { PlaywrightDriver } from "../src/modules/runner/playwrightDriver.js";
import { ReplayEngine, type EngineResult } from "../src/modules/runner/engine.js";
import { closeAllBrowsers } from "../src/lib/browsers.js";

const page = (body: string) => `<!doctype html><html><head><title>Shop</title></head><body>
<header><nav><a href="#">Home</a> <a href="#">Cart</a></nav></header>
<main><h1>Product</h1><p>A nice product.</p>${body}<p id="msg" role="status"></p></main>
<script>
  document.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b && b.dataset.action === "buy") document.getElementById("msg").textContent = "Purchased";
  });
</script></body></html>`;

const FIXTURES: Record<string, string> = {
  // Version the test is recorded on.
  "/v1": page(`<button id="buy-btn" class="btn primary" data-testid="buy" data-action="buy">Buy now</button>`),
  // Test id and id removed: the primary locator breaks, a record-time backup (role/text) still matches.
  "/v2": page(`<button class="button-x1" data-action="buy">Buy now</button>`),
  // Refactor: test id and id renamed, label slightly edited, plus an unrelated button so the
  // recorded `//button` backup is ambiguous. No recorded locator matches; similarity must find it.
  "/v3": page(`<button class="link">Add to wishlist</button> <button id="buy-button" class="btn primary" data-testid="buy-now" data-action="buy">Buy now!</button>`),
  // Everything identifying changed at once: too little evidence, healing must refuse (C1).
  "/v3b": page(`<button class="link">Add to wishlist</button> <button class="cta" data-action="buy">Buy it now</button>`),
  // Two equally plausible candidates: healing must refuse to guess (C1 margin rule).
  "/v4": page(`<button class="cta" data-action="buy">Buy it now</button><button class="cta" data-action="buy">Buy it now</button>`),
  // The button works but the confirmation text changed: assertions must fail, never heal (C3).
  "/v5": page(`<button id="buy-btn" data-testid="buy" data-action="other">Buy now</button>`).replace(
    'if (b && b.dataset.action === "buy")',
    'if (b) document.getElementById("msg").textContent = "Order placed"; if (false)',
  ),
};

let server: Server;
let base = "";
let browser: Browser;
let buyTarget: Target;
let msgTarget: Target;

const settings = {
  ...DEFAULT_SETTINGS,
  run: { retries: 0, stepTimeoutMs: 4_000, assertionTimeoutMs: 2_000, healAfterMs: 800 },
};

async function replay(path: string): Promise<EngineResult> {
  const driver = await PlaywrightDriver.create("chrome", { width: 1280, height: 800 }, { testIdAttributes: [], healing: settings.healing });
  try {
    const steps: Step[] = [
      { id: "s1", type: "click", target: buyTarget },
      { id: "s2", type: "assertText", target: msgTarget, expected: { text: "Purchased", match: "equals" } },
    ];
    const engine = new ReplayEngine(driver, settings, {
      onStep: async () => undefined,
      isCancelled: async () => false,
      storeScreenshot: async () => "test/screenshot.png",
    });
    return await engine.execute({ startUrl: `${base}${path}`, steps });
  } finally {
    await driver.close();
  }
}

const step = (r: EngineResult, i: number): StepResult | undefined => r.stepResults.find((s) => s.index === i);

beforeAll(async () => {
  server = createServer((req, res) => {
    const html = FIXTURES[req.url ?? ""];
    res.writeHead(html ? 200 : 404, { "Content-Type": "text/html" });
    res.end(html ?? "not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // "Record" on v1 with the same in-page runtime the recorder uses.
  browser = await chromium.launch();
  const p = await browser.newPage();
  await p.addInitScript({ content: PAGE_BUNDLE });
  await p.goto(`${base}/v1`);
  const targets = await p.evaluate(() => {
    const m10 = (window as unknown as { __m10: { targetFor(el: Element): unknown } }).__m10;
    return [m10.targetFor(document.querySelector("button")!), m10.targetFor(document.getElementById("msg")!)];
  });
  [buyTarget, msgTarget] = targets as [Target, Target];
});

afterAll(async () => {
  await browser?.close();
  await closeAllBrowsers();
  await new Promise((r) => server?.close(r));
});

describe("record-time locators", () => {
  it("ranks the test id first and keeps backups", () => {
    expect(buyTarget.locators[0]).toMatchObject({ kind: "testid", value: "data-testid=buy" });
    expect(buyTarget.locators.length).toBeGreaterThan(2);
    expect(buyTarget.fingerprint?.tag).toBe("button");
  });
});

describe("replay engine", () => {
  it("passes on the recorded page via the primary locator", async () => {
    const r = await replay("/v1");
    expect(r.status, r.error).toBe("passed");
    expect(step(r, 0)).toMatchObject({ status: "passed", via: "primary" });
  });

  it("falls back to a record-time backup when the primary locator breaks", async () => {
    const r = await replay("/v2");
    expect(r.status, r.error).toBe("passed");
    expect(step(r, 0)?.via).toBe("backup");
  });

  it("heals by similarity and reports it, with suggested locators", async () => {
    const r = await replay("/v3");
    expect(r.status, r.error).toBe("passed");
    const s = step(r, 0)!;
    expect(s.status).toBe("healed");
    expect(s.via).toBe("similarity");
    expect(s.score).toBeGreaterThanOrEqual(settings.healing.minScore);
    expect(s.suggested?.length).toBeGreaterThan(0);
  });

  it("refuses to heal when too little of the fingerprint survives", async () => {
    const r = await replay("/v3b");
    expect(r.status).toBe("failed");
    expect(["healing_rejected", "locator"]).toContain(step(r, 0)?.failureClass);
  });

  it("refuses to guess between equally similar candidates", async () => {
    const r = await replay("/v4");
    expect(r.status).toBe("failed");
    expect(step(r, 0)?.status).toBe("failed");
    expect(["healing_rejected", "locator"]).toContain(step(r, 0)?.failureClass);
  });

  it("never heals assertions: a changed text fails as an assertion", async () => {
    const r = await replay("/v5");
    expect(r.status).toBe("failed");
    expect(step(r, 0)?.status).toBe("passed");
    expect(step(r, 1)).toMatchObject({ status: "failed", failureClass: "assertion" });
  });
});
