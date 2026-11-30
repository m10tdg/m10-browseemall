// Visual testing job: screenshots per browser × resolution, compared with approved baselines
// (regression) and with a reference browser at the same resolution (cross-browser).
import { and, eq } from "drizzle-orm";
import { db, schema } from "../../db/client.js";
import { newContext, type BrowserName } from "../../lib/browsers.js";
import { errorMessage } from "../../lib/errors.js";
import { diffPng, pngSize } from "../../lib/image.js";
import { getArtifact, putArtifact } from "../../lib/storage.js";

const MAX_FULL_PAGE_HEIGHT = 12_000;

async function capture(browser: BrowserName, url: string, width: number, height: number, fullPage: boolean, delayMs: number): Promise<Buffer> {
  const context = await newContext(browser, { width, height });
  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: "load", timeout: 60_000 });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    // Let lazy content render and animations settle; then wait the user-defined delay.
    await page.evaluate(() => document.fonts?.ready).catch(() => undefined);
    if (delayMs > 0) await page.waitForTimeout(Math.min(delayMs, 30_000));
    if (!fullPage) return await page.screenshot({ type: "png", animations: "disabled", scale: "css" });
    const docHeight = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)).catch(() => height);
    return await page.screenshot({
      type: "png",
      fullPage: true,
      animations: "disabled",
      scale: "css",
      clip: docHeight > MAX_FULL_PAGE_HEIGHT ? { x: 0, y: 0, width, height: MAX_FULL_PAGE_HEIGHT } : undefined,
    });
  } finally {
    await context.close().catch(() => undefined);
  }
}

export async function runVisualJob(runId: string): Promise<void> {
  const [run] = await db.select().from(schema.visualRuns).where(eq(schema.visualRuns.id, runId));
  if (!run || run.status !== "queued") return;
  const started = Date.now();
  await db.update(schema.visualRuns).set({ status: "running" }).where(eq(schema.visualRuns.id, runId));
  const shots = await db.select().from(schema.visualShots).where(eq(schema.visualShots.runId, runId));
  const images = new Map<string, Buffer>(); // `${browser}@${w}x${h}` → png

  for (const shot of shots) {
    try {
      const png = await capture(shot.browser as BrowserName, run.url, shot.width, shot.height, run.fullPage, run.delayMs);
      images.set(`${shot.browser}@${shot.width}x${shot.height}`, png);
      const size = pngSize(png);
      const imageKey = await putArtifact(run.tenantId, `visual/${runId}`, png);
      const [baseline] = await db
        .select()
        .from(schema.visualBaselines)
        .where(
          and(
            eq(schema.visualBaselines.tenantId, run.tenantId),
            eq(schema.visualBaselines.url, run.url),
            eq(schema.visualBaselines.browser, shot.browser),
            eq(schema.visualBaselines.width, shot.width),
            eq(schema.visualBaselines.height, shot.height),
            eq(schema.visualBaselines.fullPage, run.fullPage),
          ),
        );
      let status = "new";
      let mismatchPct: number | null = null;
      let diffKey: string | null = null;
      if (baseline) {
        const base = await getArtifact(baseline.imageKey).catch(() => null);
        if (base) {
          const d = diffPng(base, png);
          mismatchPct = d.mismatchPct;
          diffKey = await putArtifact(run.tenantId, `visual/${runId}`, d.diffPng);
          status = d.mismatchPct <= run.tolerance ? "passed" : "failed";
        }
      }
      await db
        .update(schema.visualShots)
        .set({ imageKey, imageWidth: size.width, imageHeight: size.height, baselineId: baseline?.id ?? null, mismatchPct, diffKey, status })
        .where(eq(schema.visualShots.id, shot.id));
    } catch (err) {
      await db
        .update(schema.visualShots)
        .set({ status: "error", error: errorMessage(err).split("\n")[0].slice(0, 500) })
        .where(eq(schema.visualShots.id, shot.id));
    }
  }

  // Cross-browser comparison against the reference browser at each resolution.
  const ref = run.referenceBrowser ?? run.browsers[0];
  for (const shot of shots) {
    if (shot.browser === ref) continue;
    const a = images.get(`${ref}@${shot.width}x${shot.height}`);
    const b = images.get(`${shot.browser}@${shot.width}x${shot.height}`);
    if (!a || !b) continue;
    const d = diffPng(a, b);
    const refDiffKey = await putArtifact(run.tenantId, `visual/${runId}`, d.diffPng);
    await db.update(schema.visualShots).set({ refDiffKey, refMismatchPct: d.mismatchPct }).where(eq(schema.visualShots.id, shot.id));
  }

  const final = await db.select({ status: schema.visualShots.status }).from(schema.visualShots).where(eq(schema.visualShots.runId, runId));
  const status = final.every((s) => s.status === "error")
    ? "error"
    : final.some((s) => s.status === "failed" || s.status === "error")
      ? "failed"
      : "passed";
  await db
    .update(schema.visualRuns)
    .set({ status, finishedAt: new Date(), durationMs: Date.now() - started, error: status === "error" ? "All screenshots failed" : null })
    .where(eq(schema.visualRuns.id, runId));
}
