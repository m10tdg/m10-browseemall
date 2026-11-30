import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  HealingSettings,
  Locator,
  Fingerprint,
  Step,
  StepResult,
  FailureClass,
} from "@m10/bea-core";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

const id = () => uuid("id").primaryKey().default(sql`gen_random_uuid()`);
const tenantId = () => uuid("tenant_id").notNull();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export interface Resolution {
  width: number;
  height: number;
}

export interface TenantSettingsData {
  testIdAttributes: string[];
  healing: HealingSettings;
  run: { retries: number; stepTimeoutMs: number; assertionTimeoutMs: number; healAfterMs: number };
  compatTargets: Record<string, string>;
}

// ── Settings ────────────────────────────────────────────────────────────────

export const tenantSettings = pgTable("tenant_settings", {
  tenantId: uuid("tenant_id").primaryKey(),
  data: jsonb("data").$type<TenantSettingsData>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ── Live testing & compare ──────────────────────────────────────────────────

export const compareGroups = pgTable(
  "compare_groups",
  {
    id: id(),
    tenantId: tenantId(),
    userId: uuid("user_id").notNull(),
    url: text("url").notNull(),
    browsers: text("browsers").array().notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    status: text("status").notNull().default("active"),
    snapshot: jsonb("snapshot"),
    createdAt: createdAt(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [index("compare_groups_tenant_idx").on(t.tenantId, t.createdAt)],
);

export const liveSessions = pgTable(
  "live_sessions",
  {
    id: id(),
    tenantId: tenantId(),
    userId: uuid("user_id").notNull(),
    kind: text("kind").notNull(), // live | compare | record
    compareGroupId: uuid("compare_group_id"),
    testId: uuid("test_id"),
    url: text("url").notNull(),
    browser: text("browser").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    status: text("status").notNull().default("starting"), // starting | active | closed | error
    error: text("error"),
    startedAt: createdAt(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    durationMs: integer("duration_ms"),
  },
  (t) => [index("live_sessions_tenant_idx").on(t.tenantId, t.startedAt)],
);

// ── Visual testing ──────────────────────────────────────────────────────────

export const visualRuns = pgTable(
  "visual_runs",
  {
    id: id(),
    tenantId: tenantId(),
    userId: uuid("user_id").notNull(),
    url: text("url").notNull(),
    browsers: text("browsers").array().notNull(),
    resolutions: jsonb("resolutions").$type<Resolution[]>().notNull(),
    fullPage: boolean("full_page").notNull().default(false),
    delayMs: integer("delay_ms").notNull().default(0),
    tolerance: doublePrecision("tolerance").notNull().default(0.1),
    referenceBrowser: text("reference_browser"),
    status: text("status").notNull().default("queued"),
    error: text("error"),
    createdAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    durationMs: integer("duration_ms"),
  },
  (t) => [index("visual_runs_tenant_idx").on(t.tenantId, t.createdAt)],
);

export const visualShots = pgTable(
  "visual_shots",
  {
    id: id(),
    runId: uuid("run_id")
      .notNull()
      .references(() => visualRuns.id, { onDelete: "cascade" }),
    tenantId: tenantId(),
    browser: text("browser").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    imageKey: text("image_key"),
    imageWidth: integer("image_width"),
    imageHeight: integer("image_height"),
    baselineId: uuid("baseline_id"),
    diffKey: text("diff_key"),
    mismatchPct: doublePrecision("mismatch_pct"),
    refDiffKey: text("ref_diff_key"),
    refMismatchPct: doublePrecision("ref_mismatch_pct"),
    status: text("status").notNull().default("pending"), // pending | new | passed | failed | approved | error
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [index("visual_shots_run_idx").on(t.runId)],
);

export const visualBaselines = pgTable(
  "visual_baselines",
  {
    id: id(),
    tenantId: tenantId(),
    url: text("url").notNull(),
    browser: text("browser").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    fullPage: boolean("full_page").notNull().default(false),
    imageKey: text("image_key").notNull(),
    approvedBy: uuid("approved_by").notNull(),
    approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("visual_baselines_key").on(t.tenantId, t.url, t.browser, t.width, t.height, t.fullPage)],
);

// ── Page analytics ──────────────────────────────────────────────────────────

export interface AnalyticsIssue {
  category: "network" | "javascript" | "html" | "css" | "compatibility" | "performance" | "seo" | "accessibility" | "security";
  severity: "error" | "warning" | "info";
  message: string;
  resource?: string;
  line?: number;
  column?: number;
  feature?: string;
  browsers?: string[];
  count?: number;
}

export const analyticsReports = pgTable(
  "analytics_reports",
  {
    id: id(),
    tenantId: tenantId(),
    userId: uuid("user_id").notNull(),
    url: text("url").notNull(),
    browsers: text("browsers").array().notNull(),
    maxPages: integer("max_pages").notNull().default(1),
    status: text("status").notNull().default("queued"),
    error: text("error"),
    summary: jsonb("summary"),
    createdAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    durationMs: integer("duration_ms"),
  },
  (t) => [index("analytics_reports_tenant_idx").on(t.tenantId, t.createdAt)],
);

export const analyticsPages = pgTable(
  "analytics_pages",
  {
    id: id(),
    reportId: uuid("report_id")
      .notNull()
      .references(() => analyticsReports.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    httpStatus: integer("http_status"),
    vitals: jsonb("vitals").$type<Record<string, unknown>>().notNull().default({}),
    issues: jsonb("issues").$type<AnalyticsIssue[]>().notNull().default([]),
    score: integer("score"),
    createdAt: createdAt(),
  },
  (t) => [index("analytics_pages_report_idx").on(t.reportId)],
);

// ── Test recorder ───────────────────────────────────────────────────────────

export const tests = pgTable(
  "tests",
  {
    id: id(),
    tenantId: tenantId(),
    createdBy: uuid("created_by").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    startUrl: text("start_url").notNull(),
    viewport: jsonb("viewport").$type<Resolution>(),
    steps: jsonb("steps").$type<Step[]>().notNull().default([]),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    version: integer("version").notNull().default(1),
    useSessionState: boolean("use_session_state").notNull().default(false),
    sessionState: bytea("session_state"),
    sessionStateSavedAt: timestamp("session_state_saved_at", { withTimezone: true }),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastStatus: text("last_status"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("tests_tenant_idx").on(t.tenantId, t.updatedAt)],
);

export const suites = pgTable("suites", {
  id: id(),
  tenantId: tenantId(),
  name: text("name").notNull(),
  description: text("description"),
  testIds: uuid("test_ids").array().notNull().default(sql`'{}'::uuid[]`),
  browsers: text("browsers").array().notNull().default(sql`'{chrome}'::text[]`),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const testRuns = pgTable(
  "test_runs",
  {
    id: id(),
    tenantId: tenantId(),
    userId: uuid("user_id").notNull(),
    testId: uuid("test_id").references(() => tests.id, { onDelete: "set null" }),
    suiteId: uuid("suite_id"),
    batchId: uuid("batch_id"),
    testName: text("test_name").notNull(),
    testVersion: integer("test_version").notNull(),
    testSnapshot: jsonb("test_snapshot").$type<{ startUrl: string; steps: Step[]; viewport?: Resolution }>().notNull(),
    browser: text("browser").notNull(),
    engine: text("engine").notNull().default("playwright"), // playwright | grid
    gridId: text("grid_id"),
    status: text("status").notNull().default("queued"), // queued | running | passed | failed | flaky | error | cancelled
    strictPassed: boolean("strict_passed"),
    attempts: integer("attempts").notNull().default(0),
    stepResults: jsonb("step_results").$type<StepResult[]>().notNull().default([]),
    failureClass: text("failure_class").$type<FailureClass>(),
    error: text("error"),
    durationMs: integer("duration_ms"),
    createdAt: createdAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [index("test_runs_tenant_idx").on(t.tenantId, t.createdAt), index("test_runs_test_idx").on(t.testId, t.createdAt)],
);

/** Accepted / rejected repair suggestions (G2) — labelled data for future weight tuning (B5). */
export const repairFeedback = pgTable("repair_feedback", {
  id: id(),
  tenantId: tenantId(),
  testId: uuid("test_id").notNull(),
  stepId: text("step_id").notNull(),
  runId: uuid("run_id"),
  userId: uuid("user_id").notNull(),
  decision: text("decision").notNull(), // accepted | rejected
  previous: jsonb("previous").$type<Locator[]>(),
  suggested: jsonb("suggested").$type<Locator[]>(),
  suggestedFingerprint: jsonb("suggested_fingerprint").$type<Fingerprint>(),
  createdAt: createdAt(),
});

// ── Selenium Grid ───────────────────────────────────────────────────────────

export const grids = pgTable("grids", {
  id: id(),
  tenantId: tenantId(),
  name: text("name").notNull(),
  url: text("url").notNull(),
  registrationSecret: bytea("registration_secret"),
  createdAt: createdAt(),
});
