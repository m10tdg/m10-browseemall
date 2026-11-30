import type { FastifyInstance } from "fastify";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../../db/client.js";
import { authenticate, requireRole, WRITERS } from "../../lib/auth.js";
import { BROWSERS, parseResolution } from "../../lib/browsers.js";
import { badRequest, notFound } from "../../lib/errors.js";
import { limitParam, parse, uuidParam } from "../../lib/http.js";
import { enqueue, QUEUES } from "../../lib/queue.js";
import { signedUrl } from "../../lib/storage.js";
import { assertAllowedUrl } from "../../lib/urlGuard.js";

const createSchema = z.object({
  url: z.string().min(1),
  browsers: z.array(z.enum(BROWSERS)).min(1).max(4),
  resolutions: z.array(z.string()).min(1).max(6),
  fullPage: z.boolean().default(false),
  delayMs: z.number().int().min(0).max(30_000).default(0),
  /** Allowed mismatch in percent of pixels before a shot fails. */
  tolerance: z.number().min(0).max(100).default(0.1),
  referenceBrowser: z.enum(BROWSERS).optional(),
});

function serializeShot(s: typeof schema.visualShots.$inferSelect) {
  return {
    id: s.id,
    browser: s.browser,
    resolution: `${s.width}x${s.height}`,
    status: s.status,
    error: s.error,
    imageUrl: signedUrl(s.imageKey),
    imageWidth: s.imageWidth,
    imageHeight: s.imageHeight,
    hasBaseline: !!s.baselineId,
    diffUrl: signedUrl(s.diffKey),
    mismatchPct: s.mismatchPct,
    refDiffUrl: signedUrl(s.refDiffKey),
    refMismatchPct: s.refMismatchPct,
  };
}

async function loadRun(tenantId: string, id: string) {
  const [run] = await db
    .select()
    .from(schema.visualRuns)
    .where(and(eq(schema.visualRuns.id, id), eq(schema.visualRuns.tenantId, tenantId)));
  if (!run) throw notFound("Visual test not found");
  const shots = await db.select().from(schema.visualShots).where(eq(schema.visualShots.runId, id));
  const bOrder = new Map(run.browsers.map((b, i) => [b, i]));
  shots.sort((a, b) => a.width - b.width || (bOrder.get(a.browser) ?? 0) - (bOrder.get(b.browser) ?? 0));
  return { run, shots };
}

function serializeRun(run: typeof schema.visualRuns.$inferSelect, shots: (typeof schema.visualShots.$inferSelect)[]) {
  return {
    id: run.id,
    url: run.url,
    browsers: run.browsers,
    resolutions: run.resolutions.map((r) => `${r.width}x${r.height}`),
    fullPage: run.fullPage,
    delayMs: run.delayMs,
    tolerance: run.tolerance,
    referenceBrowser: run.referenceBrowser ?? run.browsers[0],
    status: run.status,
    error: run.error,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
    durationMs: run.durationMs,
    counts: {
      total: shots.length,
      passed: shots.filter((s) => s.status === "passed" || s.status === "approved").length,
      failed: shots.filter((s) => s.status === "failed").length,
      new: shots.filter((s) => s.status === "new").length,
      error: shots.filter((s) => s.status === "error").length,
    },
  };
}

export async function visualRoutes(app: FastifyInstance): Promise<void> {
  app.get("/visual/runs", { preHandler: authenticate }, async (req) => {
    const runs = await db
      .select()
      .from(schema.visualRuns)
      .where(eq(schema.visualRuns.tenantId, req.user.tenantId))
      .orderBy(desc(schema.visualRuns.createdAt))
      .limit(limitParam(req.query));
    const shots = runs.length ? await db.select().from(schema.visualShots).where(inArray(schema.visualShots.runId, runs.map((r) => r.id))) : [];
    return { items: runs.map((r) => serializeRun(r, shots.filter((s) => s.runId === r.id))) };
  });

  app.post("/visual/runs", { preHandler: [authenticate, requireRole(WRITERS)] }, async (req, reply) => {
    const body = parse(createSchema, req.body);
    const url = await assertAllowedUrl(body.url);
    const browsers = Array.from(new Set(body.browsers));
    const resolutions = Array.from(new Set(body.resolutions)).map(parseResolution);
    if (browsers.length * resolutions.length > 16) throw badRequest("At most 16 screenshots per run");
    const [run] = await db
      .insert(schema.visualRuns)
      .values({
        tenantId: req.user.tenantId,
        userId: req.user.id,
        url,
        browsers,
        resolutions,
        fullPage: body.fullPage,
        delayMs: body.delayMs,
        tolerance: body.tolerance,
        referenceBrowser: body.referenceBrowser && browsers.includes(body.referenceBrowser) ? body.referenceBrowser : browsers[0],
      })
      .returning();
    await db.insert(schema.visualShots).values(
      resolutions.flatMap((r) => browsers.map((browser) => ({ runId: run.id, tenantId: req.user.tenantId, browser, width: r.width, height: r.height }))),
    );
    await enqueue(QUEUES.visual, { id: run.id });
    const loaded = await loadRun(req.user.tenantId, run.id);
    reply.code(201);
    return { run: serializeRun(loaded.run, loaded.shots), shots: loaded.shots.map(serializeShot) };
  });

  app.get("/visual/runs/:id", { preHandler: authenticate }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    const { run, shots } = await loadRun(req.user.tenantId, id);
    return { run: serializeRun(run, shots), shots: shots.map(serializeShot) };
  });

  /** Approve shots as the new baseline for their URL/browser/resolution. */
  app.post("/visual/runs/:id/approve", { preHandler: [authenticate, requireRole(WRITERS)] }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    const body = parse(z.object({ shotIds: z.array(z.string().uuid()).optional() }), req.body);
    const { run, shots } = await loadRun(req.user.tenantId, id);
    const targets = shots.filter((s) => s.imageKey && s.status !== "error" && (!body.shotIds || body.shotIds.includes(s.id)));
    if (!targets.length) throw badRequest("No screenshots to approve");
    for (const s of targets) {
      const [baseline] = await db
        .insert(schema.visualBaselines)
        .values({
          tenantId: req.user.tenantId,
          url: run.url,
          browser: s.browser,
          width: s.width,
          height: s.height,
          fullPage: run.fullPage,
          imageKey: s.imageKey!,
          approvedBy: req.user.id,
        })
        .onConflictDoUpdate({
          target: [schema.visualBaselines.tenantId, schema.visualBaselines.url, schema.visualBaselines.browser, schema.visualBaselines.width, schema.visualBaselines.height, schema.visualBaselines.fullPage],
          set: { imageKey: s.imageKey!, approvedBy: req.user.id, approvedAt: new Date() },
        })
        .returning();
      await db.update(schema.visualShots).set({ status: "approved", baselineId: baseline.id }).where(eq(schema.visualShots.id, s.id));
    }
    const remaining = await db.select({ status: schema.visualShots.status }).from(schema.visualShots).where(eq(schema.visualShots.runId, id));
    if (!remaining.some((r) => r.status === "failed")) {
      await db.update(schema.visualRuns).set({ status: "passed" }).where(eq(schema.visualRuns.id, id));
    }
    const loaded = await loadRun(req.user.tenantId, id);
    return { run: serializeRun(loaded.run, loaded.shots), shots: loaded.shots.map(serializeShot) };
  });

  app.post("/visual/runs/:id/rerun", { preHandler: [authenticate, requireRole(WRITERS)] }, async (req, reply) => {
    const id = uuidParam((req.params as { id: string }).id);
    const { run } = await loadRun(req.user.tenantId, id);
    const [copy] = await db
      .insert(schema.visualRuns)
      .values({
        tenantId: run.tenantId,
        userId: req.user.id,
        url: run.url,
        browsers: run.browsers,
        resolutions: run.resolutions,
        fullPage: run.fullPage,
        delayMs: run.delayMs,
        tolerance: run.tolerance,
        referenceBrowser: run.referenceBrowser,
      })
      .returning();
    await db.insert(schema.visualShots).values(
      run.resolutions.flatMap((r) => run.browsers.map((browser) => ({ runId: copy.id, tenantId: run.tenantId, browser, width: r.width, height: r.height }))),
    );
    await enqueue(QUEUES.visual, { id: copy.id });
    reply.code(201);
    return { id: copy.id };
  });
}
