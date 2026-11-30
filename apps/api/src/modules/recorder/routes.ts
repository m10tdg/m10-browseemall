// Test Recorder: tests, record sessions, runs (Playwright / Selenium Grid), repair report
// actions (G1/G2), import (Chrome Recorder JSON) / export (Playwright + Selenium), suites,
// selector health (G4) and tenant recorder settings (A2 test-id attributes, healing gate).
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ACTION_TYPES,
  ASSERTION_TYPES,
  EXPORT_LANGUAGES,
  LOCATOR_KINDS,
  exportTest,
  importChromeRecording,
  type Locator,
  type Step,
} from "@m10/bea-core";
import { db, schema } from "../../db/client.js";
import { authenticate, requireRole, WRITERS } from "../../lib/auth.js";
import { BROWSERS, parseResolution } from "../../lib/browsers.js";
import { decrypt } from "../../lib/crypto.js";
import { badRequest, notFound } from "../../lib/errors.js";
import { limitParam, parse, uuidParam } from "../../lib/http.js";
import { enqueue, QUEUES } from "../../lib/queue.js";
import { DEFAULT_SETTINGS, getSettings, saveSettings } from "../../lib/settings.js";
import { signedUrl } from "../../lib/storage.js";
import { assertAllowedUrl } from "../../lib/urlGuard.js";
import { getGridRef } from "../grid/client.js";
import { assertSessionCapacity, serializeSession } from "../live/routes.js";
import { sessions } from "../live/sessionManager.js";

const W = [authenticate, requireRole(WRITERS)];

// ── Validation ──────────────────────────────────────────────────────────────

const locatorSchema = z.object({
  kind: z.enum(LOCATOR_KINDS),
  value: z.string().min(1).max(2000),
  scope: z.string().max(2000).optional(),
  matches: z.number().optional(),
});

const stepSchema = z
  .object({
    id: z.string().min(1).max(100),
    type: z.enum([...ACTION_TYPES, ...ASSERTION_TYPES]),
    target: z
      .object({
        frames: z.array(z.string().max(2000)).optional(),
        locators: z.array(locatorSchema).max(20),
        fingerprint: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
    value: z.string().max(20_000).optional(),
    expected: z
      .object({
        text: z.string().max(5000).optional(),
        match: z.enum(["equals", "contains", "regex"]).optional(),
        count: z.number().int().min(0).optional(),
        checked: z.boolean().optional(),
        enabled: z.boolean().optional(),
      })
      .optional(),
    description: z.string().max(500).optional(),
    waitHint: z.object({ appeared: z.array(z.string()).optional(), disappeared: z.array(z.string()).optional(), urlChanged: z.boolean().optional() }).optional(),
    timeoutMs: z.number().int().min(500).max(120_000).optional(),
    optional: z.boolean().optional(),
  })
  .passthrough();

const viewportSchema = z.object({ width: z.number().int().min(240).max(3840), height: z.number().int().min(240).max(2400) });

const createTestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  startUrl: z.string().min(1),
  description: z.string().max(2000).optional(),
  viewport: viewportSchema.optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
});

const updateTestSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  startUrl: z.string().min(1).optional(),
  description: z.string().max(2000).nullable().optional(),
  viewport: viewportSchema.nullable().optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  steps: z.array(stepSchema).max(1000).optional(),
  useSessionState: z.boolean().optional(),
});

const runSchema = z.object({
  browsers: z.array(z.enum(BROWSERS)).min(1).max(4),
  engine: z.enum(["playwright", "grid"]).default("playwright"),
  gridId: z.string().optional(),
});

// ── Serializers ─────────────────────────────────────────────────────────────

type TestRow = typeof schema.tests.$inferSelect;
type RunRow = typeof schema.testRuns.$inferSelect;

function testSummary(t: TestRow) {
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    startUrl: t.startUrl,
    viewport: t.viewport,
    tags: t.tags,
    stepCount: t.steps.length,
    assertionCount: t.steps.filter((s) => s.type.startsWith("assert")).length,
    version: t.version,
    useSessionState: t.useSessionState,
    hasSessionState: !!t.sessionState,
    sessionStateSavedAt: t.sessionStateSavedAt,
    lastRunAt: t.lastRunAt,
    lastStatus: t.lastStatus,
    recording: false,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

function runSummary(r: RunRow) {
  const healed = r.stepResults.filter((s) => s.status === "healed").length;
  return {
    id: r.id,
    testId: r.testId,
    testName: r.testName,
    testVersion: r.testVersion,
    suiteId: r.suiteId,
    batchId: r.batchId,
    browser: r.browser,
    engine: r.engine,
    gridId: r.gridId,
    status: r.status,
    strictPassed: r.strictPassed,
    attempts: r.attempts,
    failureClass: r.failureClass,
    error: r.error,
    stepsTotal: r.testSnapshot.steps.length,
    stepsDone: r.stepResults.length,
    healedSteps: healed,
    durationMs: r.durationMs,
    createdAt: r.createdAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
  };
}

function runDetail(r: RunRow) {
  return {
    ...runSummary(r),
    steps: r.testSnapshot.steps,
    startUrl: r.testSnapshot.startUrl,
    stepResults: r.stepResults.map((s) => ({ ...s, screenshotUrl: signedUrl(s.screenshotKey) })),
  };
}

async function loadTest(tenantId: string, id: string): Promise<TestRow> {
  const [t] = await db.select().from(schema.tests).where(and(eq(schema.tests.id, uuidParam(id)), eq(schema.tests.tenantId, tenantId)));
  if (!t) throw notFound("Test not found");
  return t;
}

async function queueRuns(
  tenantId: string,
  userId: string,
  tests: TestRow[],
  body: z.infer<typeof runSchema>,
  suiteId?: string,
): Promise<RunRow[]> {
  if (body.engine === "grid") await getGridRef(tenantId, body.gridId ?? "default");
  const batchId = randomUUID();
  const rows: (typeof schema.testRuns.$inferInsert)[] = [];
  for (const t of tests) {
    if (!t.steps.length) throw badRequest(`Test "${t.name}" has no steps yet`);
    for (const browser of Array.from(new Set(body.browsers))) {
      rows.push({
        tenantId,
        userId,
        testId: t.id,
        suiteId,
        batchId,
        testName: t.name,
        testVersion: t.version,
        testSnapshot: { startUrl: t.startUrl, steps: t.steps, viewport: t.viewport ?? undefined },
        browser,
        engine: body.engine,
        gridId: body.engine === "grid" ? (body.gridId ?? "default") : null,
      });
    }
  }
  const inserted = await db.insert(schema.testRuns).values(rows).returning();
  for (const r of inserted) await enqueue(QUEUES.testRun, { id: r.id });
  return inserted;
}

export async function recorderRoutes(app: FastifyInstance): Promise<void> {
  // ── Tests ──
  app.get("/recorder/tests", { preHandler: authenticate }, async (req) => {
    const rows = await db
      .select()
      .from(schema.tests)
      .where(eq(schema.tests.tenantId, req.user.tenantId))
      .orderBy(desc(schema.tests.updatedAt))
      .limit(limitParam(req.query, 100, 500));
    const recording = await db
      .select({ testId: schema.liveSessions.testId, id: schema.liveSessions.id })
      .from(schema.liveSessions)
      .where(and(eq(schema.liveSessions.tenantId, req.user.tenantId), eq(schema.liveSessions.kind, "record"), eq(schema.liveSessions.status, "active")));
    const activeTests = new Set(recording.filter((r) => sessions.get(r.id)).map((r) => r.testId));
    return { items: rows.map((t) => ({ ...testSummary(t), recording: activeTests.has(t.id) })) };
  });

  app.post("/recorder/tests", { preHandler: W }, async (req, reply) => {
    const body = parse(createTestSchema, req.body);
    const startUrl = await assertAllowedUrl(body.startUrl);
    const [t] = await db
      .insert(schema.tests)
      .values({ tenantId: req.user.tenantId, createdBy: req.user.id, name: body.name, startUrl, description: body.description, viewport: body.viewport, tags: body.tags ?? [] })
      .returning();
    reply.code(201);
    return { test: { ...testSummary(t), steps: t.steps } };
  });

  app.get("/recorder/tests/:id", { preHandler: authenticate }, async (req) => {
    const t = await loadTest(req.user.tenantId, (req.params as { id: string }).id);
    const runs = await db.select().from(schema.testRuns).where(eq(schema.testRuns.testId, t.id)).orderBy(desc(schema.testRuns.createdAt)).limit(15);
    const live = await db
      .select()
      .from(schema.liveSessions)
      .where(and(eq(schema.liveSessions.testId, t.id), eq(schema.liveSessions.status, "active")));
    const activeSession = live.find((s) => sessions.get(s.id));
    return {
      test: { ...testSummary(t), recording: !!activeSession, steps: t.steps },
      runs: runs.map(runSummary),
      activeSession: activeSession ? serializeSession(activeSession) : null,
    };
  });

  app.put("/recorder/tests/:id", { preHandler: W }, async (req) => {
    const t = await loadTest(req.user.tenantId, (req.params as { id: string }).id);
    const body = parse(updateTestSchema, req.body);
    const patch: Partial<typeof schema.tests.$inferInsert> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = body.name;
    if (body.description !== undefined) patch.description = body.description;
    if (body.startUrl !== undefined) patch.startUrl = await assertAllowedUrl(body.startUrl);
    if (body.viewport !== undefined) patch.viewport = body.viewport;
    if (body.tags !== undefined) patch.tags = body.tags;
    if (body.useSessionState !== undefined) patch.useSessionState = body.useSessionState;
    if (body.steps !== undefined) {
      patch.steps = body.steps as unknown as Step[];
      patch.version = t.version + 1;
    }
    const [u] = await db.update(schema.tests).set(patch).where(eq(schema.tests.id, t.id)).returning();
    return { test: { ...testSummary(u), steps: u.steps } };
  });

  app.delete("/recorder/tests/:id", { preHandler: W }, async (req) => {
    const t = await loadTest(req.user.tenantId, (req.params as { id: string }).id);
    await db.delete(schema.tests).where(eq(schema.tests.id, t.id));
    const suites = await db.select().from(schema.suites).where(eq(schema.suites.tenantId, req.user.tenantId));
    for (const s of suites.filter((x) => x.testIds.includes(t.id))) {
      await db.update(schema.suites).set({ testIds: s.testIds.filter((x) => x !== t.id) }).where(eq(schema.suites.id, s.id));
    }
    return { ok: true };
  });

  app.post("/recorder/tests/:id/duplicate", { preHandler: W }, async (req, reply) => {
    const t = await loadTest(req.user.tenantId, (req.params as { id: string }).id);
    const [copy] = await db
      .insert(schema.tests)
      .values({ tenantId: t.tenantId, createdBy: req.user.id, name: `${t.name} (copy)`, description: t.description, startUrl: t.startUrl, viewport: t.viewport, steps: t.steps, tags: t.tags })
      .returning();
    reply.code(201);
    return { test: testSummary(copy) };
  });

  app.delete("/recorder/tests/:id/session-state", { preHandler: W }, async (req) => {
    const t = await loadTest(req.user.tenantId, (req.params as { id: string }).id);
    await db.update(schema.tests).set({ sessionState: null, sessionStateSavedAt: null, useSessionState: false }).where(eq(schema.tests.id, t.id));
    return { ok: true };
  });

  // ── Recording ──
  app.post("/recorder/tests/:id/record", { preHandler: W }, async (req, reply) => {
    const t = await loadTest(req.user.tenantId, (req.params as { id: string }).id);
    const body = parse(
      z.object({
        browser: z.enum(BROWSERS).default("chrome"),
        resolution: z.string().optional(),
        mode: z.enum(["append", "replace"]).default("append"),
        paused: z.boolean().default(false),
        useSessionState: z.boolean().default(false),
      }),
      req.body,
    );
    const live = await db.select().from(schema.liveSessions).where(and(eq(schema.liveSessions.testId, t.id), eq(schema.liveSessions.status, "active")));
    const existing = live.find((s) => sessions.get(s.id));
    if (existing) {
      reply.code(200);
      return { session: serializeSession(existing) };
    }
    assertSessionCapacity(req.user.tenantId, 1);
    const viewport = body.resolution ? parseResolution(body.resolution) : (t.viewport ?? { width: 1366, height: 768 });
    if (body.mode === "replace") {
      await db.update(schema.tests).set({ steps: [], viewport, updatedAt: new Date() }).where(eq(schema.tests.id, t.id));
    } else if (!t.viewport) {
      await db.update(schema.tests).set({ viewport }).where(eq(schema.tests.id, t.id));
    }
    const settings = await getSettings(req.user.tenantId);
    let storageState;
    if (body.useSessionState && t.sessionState) {
      try {
        storageState = JSON.parse(decrypt(t.sessionState).toString("utf8"));
      } catch {
        /* ignore unreadable state */
      }
    }
    const session = await sessions.create({
      tenantId: req.user.tenantId,
      userId: req.user.id,
      kind: "record",
      browser: body.browser,
      url: t.startUrl,
      viewport,
      testId: t.id,
      recordImmediately: !body.paused,
      testIdAttributes: settings.testIdAttributes,
      existingSteps: body.mode === "replace" ? [] : t.steps,
      storageState,
    });
    const [row] = await db.select().from(schema.liveSessions).where(eq(schema.liveSessions.id, session.id));
    reply.code(201);
    return { session: serializeSession(row) };
  });

  // ── Import / export ──
  app.post("/recorder/import", { preHandler: W, bodyLimit: 5 * 1024 * 1024 }, async (req, reply) => {
    const body = parse(z.object({ recording: z.unknown(), name: z.string().max(120).optional() }), req.body);
    let result;
    try {
      result = importChromeRecording(typeof body.recording === "string" ? JSON.parse(body.recording) : body.recording);
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : "Invalid recording");
    }
    const startUrl = await assertAllowedUrl(result.test.startUrl);
    const [t] = await db
      .insert(schema.tests)
      .values({
        tenantId: req.user.tenantId,
        createdBy: req.user.id,
        name: body.name || result.test.name,
        startUrl,
        viewport: result.test.viewport,
        steps: result.test.steps,
        tags: ["imported"],
      })
      .returning();
    reply.code(201);
    return { test: testSummary(t), warnings: result.warnings };
  });

  app.get("/recorder/tests/:id/export", { preHandler: authenticate }, async (req) => {
    const t = await loadTest(req.user.tenantId, (req.params as { id: string }).id);
    const language = String((req.query as { language?: string }).language ?? "playwright-ts");
    if (!(EXPORT_LANGUAGES as readonly string[]).includes(language)) throw badRequest(`Unsupported language. Use one of: ${EXPORT_LANGUAGES.join(", ")}`);
    // Session state is intentionally never part of an export (H2).
    return exportTest({ name: t.name, startUrl: t.startUrl, viewport: t.viewport ?? undefined, steps: t.steps }, language as (typeof EXPORT_LANGUAGES)[number]);
  });

  // ── Runs ──
  app.post("/recorder/tests/:id/run", { preHandler: W }, async (req, reply) => {
    const t = await loadTest(req.user.tenantId, (req.params as { id: string }).id);
    const body = parse(runSchema, req.body);
    const runs = await queueRuns(req.user.tenantId, req.user.id, [t], body);
    reply.code(201);
    return { runs: runs.map(runSummary) };
  });

  app.get("/recorder/runs", { preHandler: authenticate }, async (req) => {
    const q = req.query as { testId?: string; batchId?: string };
    const conds = [eq(schema.testRuns.tenantId, req.user.tenantId)];
    if (q.testId) conds.push(eq(schema.testRuns.testId, uuidParam(q.testId, "testId")));
    if (q.batchId) conds.push(eq(schema.testRuns.batchId, uuidParam(q.batchId, "batchId")));
    const rows = await db.select().from(schema.testRuns).where(and(...conds)).orderBy(desc(schema.testRuns.createdAt)).limit(limitParam(req.query, 30, 200));
    return { items: rows.map(runSummary) };
  });

  app.get("/recorder/runs/:id", { preHandler: authenticate }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    const [r] = await db.select().from(schema.testRuns).where(and(eq(schema.testRuns.id, id), eq(schema.testRuns.tenantId, req.user.tenantId)));
    if (!r) throw notFound("Run not found");
    return { run: runDetail(r) };
  });

  app.post("/recorder/runs/:id/cancel", { preHandler: W }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    const res = await db
      .update(schema.testRuns)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(and(eq(schema.testRuns.id, id), eq(schema.testRuns.tenantId, req.user.tenantId), inArray(schema.testRuns.status, ["queued", "running"])))
      .returning({ id: schema.testRuns.id });
    if (!res.length) throw badRequest("Run is not queued or running");
    return { ok: true };
  });

  /** G2: accept (promote suggested locators) or reject a repair suggestion from a run. */
  app.post("/recorder/tests/:id/steps/:stepId/repair", { preHandler: W }, async (req) => {
    const t = await loadTest(req.user.tenantId, (req.params as { id: string }).id);
    const stepId = (req.params as { stepId: string }).stepId;
    const body = parse(
      z.object({ runId: z.string().uuid(), decision: z.enum(["accept", "reject"]), locator: locatorSchema.optional() }),
      req.body,
    );
    const [run] = await db.select().from(schema.testRuns).where(and(eq(schema.testRuns.id, body.runId), eq(schema.testRuns.tenantId, req.user.tenantId)));
    if (!run) throw notFound("Run not found");
    const result = run.stepResults.find((r) => r.stepId === stepId);
    if (!result) throw badRequest("The run has no result for this step");
    const steps = t.steps.map((s) => ({ ...s }));
    const step = steps.find((s) => s.id === stepId);
    if (!step || !step.target) throw notFound("Step not found in the current test version");

    await db.insert(schema.repairFeedback).values({
      tenantId: req.user.tenantId,
      testId: t.id,
      stepId,
      runId: run.id,
      userId: req.user.id,
      decision: body.decision === "accept" ? "accepted" : "rejected",
      previous: step.target.locators,
      suggested: body.locator ? [body.locator] : result.suggested,
      suggestedFingerprint: result.suggestedFingerprint,
    });
    if (body.decision === "reject") return { ok: true, test: { ...testSummary(t), steps: t.steps } };

    let promoted: Locator[];
    if (body.locator) promoted = [body.locator];
    else if (result.suggested?.length) promoted = result.suggested;
    else if (typeof result.locatorIndex === "number" && step.target.locators[result.locatorIndex]) promoted = [step.target.locators[result.locatorIndex]];
    else throw badRequest("No repair suggestion is available for this step");
    const key = (l: Locator) => `${l.kind}\u0000${l.value}\u0000${l.scope ?? ""}`;
    const seen = new Set(promoted.map(key));
    // Promoted candidates first; the previous locators stay as backups.
    const merged = [...promoted, ...step.target.locators.filter((l) => !seen.has(key(l)))].slice(0, 10);
    step.target = { ...step.target, locators: merged, fingerprint: result.suggestedFingerprint ? { ...step.target.fingerprint, ...result.suggestedFingerprint } : step.target.fingerprint };
    const [u] = await db.update(schema.tests).set({ steps, version: t.version + 1, updatedAt: new Date() }).where(eq(schema.tests.id, t.id)).returning();
    return { ok: true, test: { ...testSummary(u), steps: u.steps } };
  });

  // ── Suites ──
  const suiteSchema = z.object({
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).optional(),
    testIds: z.array(z.string().uuid()).max(500).default([]),
    browsers: z.array(z.enum(BROWSERS)).min(1).max(4).default(["chrome"]),
  });

  app.get("/recorder/suites", { preHandler: authenticate }, async (req) => {
    const rows = await db.select().from(schema.suites).where(eq(schema.suites.tenantId, req.user.tenantId)).orderBy(desc(schema.suites.updatedAt));
    return { items: rows };
  });

  app.post("/recorder/suites", { preHandler: W }, async (req, reply) => {
    const body = parse(suiteSchema, req.body);
    const [s] = await db.insert(schema.suites).values({ tenantId: req.user.tenantId, ...body }).returning();
    reply.code(201);
    return { suite: s };
  });

  app.put("/recorder/suites/:id", { preHandler: W }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    const body = parse(suiteSchema.partial(), req.body);
    const [s] = await db
      .update(schema.suites)
      .set({ ...body, updatedAt: new Date() })
      .where(and(eq(schema.suites.id, id), eq(schema.suites.tenantId, req.user.tenantId)))
      .returning();
    if (!s) throw notFound("Suite not found");
    return { suite: s };
  });

  app.delete("/recorder/suites/:id", { preHandler: W }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    await db.delete(schema.suites).where(and(eq(schema.suites.id, id), eq(schema.suites.tenantId, req.user.tenantId)));
    return { ok: true };
  });

  app.post("/recorder/suites/:id/run", { preHandler: W }, async (req, reply) => {
    const id = uuidParam((req.params as { id: string }).id);
    const [s] = await db.select().from(schema.suites).where(and(eq(schema.suites.id, id), eq(schema.suites.tenantId, req.user.tenantId)));
    if (!s) throw notFound("Suite not found");
    const body = parse(runSchema.partial({ browsers: true }), req.body);
    const tests = s.testIds.length ? await db.select().from(schema.tests).where(and(inArray(schema.tests.id, s.testIds), eq(schema.tests.tenantId, req.user.tenantId))) : [];
    if (!tests.length) throw badRequest("The suite has no tests");
    const runs = await queueRuns(req.user.tenantId, req.user.id, tests, { browsers: body.browsers ?? (s.browsers as never), engine: body.engine ?? "playwright", gridId: body.gridId }, s.id);
    reply.code(201);
    return { batchId: runs[0]?.batchId, runs: runs.map(runSummary) };
  });

  // ── Selector health (G4) ──
  app.get("/recorder/health", { preHandler: authenticate }, async (req) => {
    const runs = await db
      .select({ results: schema.testRuns.stepResults, snapshot: schema.testRuns.testSnapshot, status: schema.testRuns.status, strict: schema.testRuns.strictPassed, testName: schema.testRuns.testName })
      .from(schema.testRuns)
      .where(and(eq(schema.testRuns.tenantId, req.user.tenantId), sql`${schema.testRuns.finishedAt} is not null`))
      .orderBy(desc(schema.testRuns.createdAt))
      .limit(500);
    const byKind: Record<string, { primary: number; backup: number; similarity: number; failed: number }> = {};
    const failureClasses: Record<string, number> = {};
    const fragile: Record<string, { test: string; step: number; healed: number; failed: number }> = {};
    let passed = 0;
    let strict = 0;
    let flaky = 0;
    for (const r of runs) {
      if (r.status === "passed" || r.status === "flaky") passed++;
      if (r.strict) strict++;
      if (r.status === "flaky") flaky++;
      for (const res of r.results) {
        const step = r.snapshot.steps[res.index];
        const kind = step?.target?.locators?.[0]?.kind;
        if (res.failureClass) failureClasses[res.failureClass] = (failureClasses[res.failureClass] ?? 0) + 1;
        if (!kind) continue;
        byKind[kind] ??= { primary: 0, backup: 0, similarity: 0, failed: 0 };
        if (res.status === "failed" && (res.failureClass === "locator" || res.failureClass === "healing_rejected")) byKind[kind].failed++;
        else if (res.via) byKind[kind][res.via]++;
        if (res.status === "healed" || (res.status === "failed" && res.failureClass === "locator")) {
          const k = `${r.testName}#${res.index}`;
          fragile[k] ??= { test: r.testName, step: res.index + 1, healed: 0, failed: 0 };
          if (res.status === "healed") fragile[k].healed++;
          else fragile[k].failed++;
        }
      }
    }
    return {
      runs: runs.length,
      passRate: runs.length ? passed / runs.length : null,
      strictPassRate: runs.length ? strict / runs.length : null,
      flakyRate: runs.length ? flaky / runs.length : null,
      byLocatorKind: byKind,
      failureClasses,
      fragileSteps: Object.values(fragile)
        .sort((a, b) => b.failed + b.healed - (a.failed + a.healed))
        .slice(0, 15),
    };
  });

  // ── Settings ──
  app.get("/settings", { preHandler: authenticate }, async (req) => ({ settings: await getSettings(req.user.tenantId), defaults: DEFAULT_SETTINGS }));

  app.put("/settings", { preHandler: [authenticate, requireRole(["admin", "test_engineer"])] }, async (req) => {
    const body = parse(
      z.object({
        testIdAttributes: z.array(z.string().trim().regex(/^[a-zA-Z_:][-a-zA-Z0-9_:.]*$/, "Invalid attribute name").max(60)).max(10).optional(),
        healing: z.object({ enabled: z.boolean(), minScore: z.number().min(0.5).max(1), minMargin: z.number().min(0).max(0.5), minAgreement: z.number().min(0).max(1) }).partial().optional(),
        run: z.object({ retries: z.number().int().min(0).max(3), stepTimeoutMs: z.number().int().min(1000).max(60_000), assertionTimeoutMs: z.number().int().min(500).max(60_000), healAfterMs: z.number().int().min(0).max(30_000) }).partial().optional(),
        compatTargets: z.record(z.enum(BROWSERS), z.string().regex(/^\d+(\.\d+)?$/)).optional(),
      }),
      req.body,
    );
    const current = await getSettings(req.user.tenantId);
    const next = {
      testIdAttributes: body.testIdAttributes ?? current.testIdAttributes,
      healing: { ...current.healing, ...body.healing },
      run: { ...current.run, ...body.run },
      compatTargets: { ...current.compatTargets, ...body.compatTargets },
    };
    await saveSettings(req.user.tenantId, next);
    return { settings: next };
  });
}
