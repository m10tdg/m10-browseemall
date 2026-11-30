import { and, inArray, eq } from "drizzle-orm";
import { buildApp } from "./app.js";
import { config } from "./config.js";
import { db, pool, schema } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { closeAllBrowsers } from "./lib/browsers.js";
import { QUEUES, registerWorker, startQueue, stopQueue } from "./lib/queue.js";
import { runAnalyticsJob } from "./modules/analytics/worker.js";
import { sessions } from "./modules/live/sessionManager.js";
import { runTestJob } from "./modules/runner/worker.js";
import { runVisualJob } from "./modules/visual/worker.js";

async function recoverInterrupted(): Promise<void> {
  // Sessions and jobs that were running when the process stopped cannot resume.
  await db.update(schema.liveSessions).set({ status: "closed", endedAt: new Date() }).where(inArray(schema.liveSessions.status, ["starting", "active"]));
  await db.update(schema.compareGroups).set({ status: "closed", endedAt: new Date() }).where(eq(schema.compareGroups.status, "active"));
  const msg = "Interrupted by a service restart";
  await db.update(schema.testRuns).set({ status: "error", error: msg, finishedAt: new Date() }).where(eq(schema.testRuns.status, "running"));
  await db.update(schema.visualRuns).set({ status: "error", error: msg, finishedAt: new Date() }).where(eq(schema.visualRuns.status, "running"));
  await db.update(schema.analyticsReports).set({ status: "error", error: msg, finishedAt: new Date() }).where(and(eq(schema.analyticsReports.status, "running")));
}

/**
 * Docker's Postgres can accept TCP before it answers queries (initdb, busy VM). Starting pg-boss
 * against a half-ready database leaves its instance registration broken, so wait until it answers.
 */
async function waitForDatabase(timeoutMs = 120_000): Promise<void> {
  const start = Date.now();
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query("select 1");
      if (attempt > 1) console.log(`[bea-api] database ready after ${Math.round((Date.now() - start) / 1000)}s`);
      return;
    } catch (err) {
      if (Date.now() - start > timeoutMs) throw err;
      if (attempt === 1 || attempt % 5 === 0) console.log(`[bea-api] waiting for database (${err instanceof Error ? err.message : err})`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function main() {
  await waitForDatabase();
  await runMigrations();
  await recoverInterrupted();
  await startQueue();
  if (config.RUN_WORKERS) {
    await registerWorker(QUEUES.visual, runVisualJob);
    await registerWorker(QUEUES.analytics, runAnalyticsJob);
    await registerWorker(QUEUES.testRun, runTestJob);
  }
  const app = await buildApp();
  await app.listen({ port: config.PORT, host: config.HOST });
  app.log.info(`browseemall-service listening on :${config.PORT} (workers: ${config.RUN_WORKERS ? config.WORKER_CONCURRENCY : "off"})`);

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    app.log.info(`${signal} received, shutting down`);
    await app.close().catch(() => undefined);
    await sessions.closeAll().catch(() => undefined);
    await stopQueue();
    await closeAllBrowsers();
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[bea-api] failed to start", err);
  process.exit(1);
});
