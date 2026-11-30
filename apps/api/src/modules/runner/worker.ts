// Test-run job: executes a recorded test in one browser on Playwright or Selenium Grid.
// Failed runs are re-executed (F6) and reported as "flaky" when a retry passes.
import { and, eq } from "drizzle-orm";
import type { StepResult } from "@m10/bea-core";
import { db, schema } from "../../db/client.js";
import type { BrowserName } from "../../lib/browsers.js";
import { decrypt } from "../../lib/crypto.js";
import { errorMessage } from "../../lib/errors.js";
import { getSettings } from "../../lib/settings.js";
import { putArtifact } from "../../lib/storage.js";
import { resolveGridUrl } from "../grid/client.js";
import type { Driver } from "./driver.js";
import { ReplayEngine, type EngineResult } from "./engine.js";
import { PlaywrightDriver } from "./playwrightDriver.js";
import { SeleniumDriver } from "./seleniumDriver.js";

export async function runTestJob(runId: string): Promise<void> {
  const [run] = await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, runId));
  if (!run || run.status !== "queued") return;
  const started = Date.now();
  await db.update(schema.testRuns).set({ status: "running", startedAt: new Date() }).where(eq(schema.testRuns.id, runId));

  const settings = await getSettings(run.tenantId);
  const cfg = { testIdAttributes: settings.testIdAttributes, healing: settings.healing };
  const snapshot = run.testSnapshot;
  const viewport = snapshot.viewport ?? { width: 1366, height: 768 };
  let storageState: { cookies: never[]; origins: never[] } | undefined;
  if (run.testId) {
    const [test] = await db
      .select({ use: schema.tests.useSessionState, state: schema.tests.sessionState })
      .from(schema.tests)
      .where(eq(schema.tests.id, run.testId));
    if (test?.use && test.state) {
      try {
        storageState = JSON.parse(decrypt(test.state).toString("utf8"));
      } catch {
        /* unreadable state: run without it */
      }
    }
  }

  const maxAttempts = Math.max(1, settings.run.retries + 1);
  let result: EngineResult | null = null;
  let attempts = 0;
  let setupError: string | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    let driver: Driver | null = null;
    try {
      if (run.engine === "grid") {
        const gridUrl = await resolveGridUrl(run.tenantId, run.gridId ?? "default");
        // Saved session state (H2) is restored on the Playwright engine only.
        driver = await SeleniumDriver.create(gridUrl, run.browser as BrowserName, viewport, cfg);
      } else {
        driver = await PlaywrightDriver.create(run.browser as BrowserName, viewport, cfg, storageState);
      }
    } catch (err) {
      setupError = errorMessage(err).split("\n")[0];
      break;
    }
    try {
      const engine = new ReplayEngine(driver, settings, {
        onStep: async (_r: StepResult, all: StepResult[]) => {
          await db.update(schema.testRuns).set({ stepResults: all, attempts: attempt }).where(eq(schema.testRuns.id, runId));
        },
        isCancelled: async () => {
          const [r] = await db.select({ s: schema.testRuns.status }).from(schema.testRuns).where(eq(schema.testRuns.id, runId));
          return r?.s === "cancelled";
        },
        storeScreenshot: (png) => putArtifact(run.tenantId, `runs/${runId}`, png),
      });
      result = await engine.execute(snapshot);
    } catch (err) {
      result = { status: "failed", stepResults: result?.stepResults ?? [], failureClass: "script", error: errorMessage(err).split("\n")[0] };
    } finally {
      await driver.close();
    }
    if (result.status !== "failed") break;
  }

  if (setupError || !result) {
    await db
      .update(schema.testRuns)
      .set({ status: "error", error: setupError ?? "Run did not start", failureClass: "browser_crash", finishedAt: new Date(), durationMs: Date.now() - started, attempts })
      .where(eq(schema.testRuns.id, runId));
    if (run.testId) await db.update(schema.tests).set({ lastRunAt: new Date(), lastStatus: "error" }).where(eq(schema.tests.id, run.testId));
    return;
  }

  const status = result.status === "passed" ? (attempts > 1 ? "flaky" : "passed") : result.status;
  // E3: "semantically strict" pass — no step relied on similarity healing.
  const strictPassed = status === "passed" && !result.stepResults.some((s) => s.via === "similarity");
  await db
    .update(schema.testRuns)
    .set({
      status,
      strictPassed,
      attempts,
      stepResults: result.stepResults,
      failureClass: result.failureClass ?? null,
      error: result.error ?? null,
      finishedAt: new Date(),
      durationMs: Date.now() - started,
    })
    .where(and(eq(schema.testRuns.id, runId)));
  if (run.testId) await db.update(schema.tests).set({ lastRunAt: new Date(), lastStatus: status }).where(eq(schema.tests.id, run.testId));
}
