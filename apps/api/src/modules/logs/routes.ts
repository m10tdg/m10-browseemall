import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client.js";
import { authenticate } from "../../lib/auth.js";
import { badRequest } from "../../lib/errors.js";
import { activity, type ActivityRow } from "../dashboard/activity.js";

const EXPORT_LIMIT = 5000;

// Window length and timeline bucket per selectable range.
const RANGES = {
  "24h": { interval: "24 hours", buckets: 24, unit: "hour" },
  "7d": { interval: "7 days", buckets: 7, unit: "day" },
  "30d": { interval: "30 days", buckets: 30, unit: "day" },
  "90d": { interval: "90 days", buckets: 90, unit: "day" },
} as const;

const LEVELS = ["error", "warning", "info", "success"] as const;
const SOURCES = ["live", "compare", "visual", "analytics", "recorder"] as const;

type Level = (typeof LEVELS)[number];

const filterSchema = z.object({
  range: z.enum(["24h", "7d", "30d", "90d"]).default("24h"),
  level: z.enum(LEVELS).optional(),
  source: z.enum(SOURCES).optional(),
  q: z.string().trim().max(200).optional(),
});

const listSchema = filterSchema.extend({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

function parse<T extends z.ZodTypeAny>(schema: T, req: FastifyRequest): z.infer<T> {
  const result = schema.safeParse(req.query ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    throw badRequest(`${issue?.path.join(".") || "query"}: ${issue?.message ?? "invalid"}`);
  }
  return result.data;
}

/**
 * The tenant's activity with a log level per entry: failures are errors,
 * cancelled / flaky / warning results are warnings, finished ones succeed and
 * anything still queued or running is informational.
 */
function entries(tenantId: string): SQL {
  return sql`
    SELECT a.*,
           CASE WHEN a.outcome = 'failed' THEN 'error'
                WHEN a.outcome = 'cancelled' OR a.raw_status IN ('warning', 'flaky') THEN 'warning'
                WHEN a.outcome = 'passed' THEN 'success'
                ELSE 'info' END AS level
      FROM (${activity(tenantId)}) a`;
}

function where(f: z.infer<typeof filterSchema>): SQL {
  const parts: SQL[] = [sql`created_at >= now() - ${RANGES[f.range].interval}::interval`];
  if (f.level) parts.push(sql`level = ${f.level}`);
  if (f.source) parts.push(sql`kind = ${f.source}`);
  if (f.q) {
    const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    parts.push(sql`(name ILIKE ${like} OR url ILIKE ${like} OR error ILIKE ${like} OR raw_status ILIKE ${like})`);
  }
  return sql.join(parts, sql` AND `);
}

type LogRow = ActivityRow & { level: Level };

const toEntry = (r: LogRow) => ({
  id: r.id,
  createdAt: new Date(r.created_at).toISOString(),
  level: r.level,
  source: r.kind,
  status: r.raw_status,
  outcome: r.outcome,
  name: r.name,
  url: r.url,
  browsers: r.browsers,
  userId: r.user_id,
  durationMs: r.duration_ms,
  error: r.error,
  details: r.extra ?? {},
});

/** Tenant activity log: every live, compare, visual, analytics and recorder run as a log entry. */
export async function logsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/logs", { preHandler: authenticate }, async (req) => {
    const f = parse(listSchema, req);
    const filtered = sql`SELECT * FROM (${entries(req.user.tenantId)}) e WHERE ${where(f)}`;
    const [rows, count] = await Promise.all([
      db.execute<LogRow>(sql`
        ${filtered}
        ORDER BY created_at DESC, id DESC
        LIMIT ${f.pageSize} OFFSET ${(f.page - 1) * f.pageSize}`),
      db.execute<{ total: string }>(sql`SELECT count(*)::text AS total FROM (${filtered}) f`),
    ]);
    return {
      items: rows.rows.map(toEntry),
      page: f.page,
      pageSize: f.pageSize,
      total: Number(count.rows[0]?.total ?? 0),
    };
  });

  app.get("/logs/summary", { preHandler: authenticate }, async (req) => {
    const { range } = parse(filterSchema.pick({ range: true }), req);
    const r = RANGES[range];
    const all = entries(req.user.tenantId);

    const buckets =
      r.unit === "hour"
        ? sql`generate_series(date_trunc('hour', now()) - interval '23 hours', date_trunc('hour', now()), interval '1 hour')`
        : sql`generate_series(current_date - ${r.buckets - 1}::int, current_date, interval '1 day')`;
    const step = r.unit === "hour" ? sql`interval '1 hour'` : sql`interval '1 day'`;

    const [totals, bySource, timeline] = await Promise.all([
      db.execute<{
        total: string;
        error: string;
        warning: string;
        info: string;
        success: string;
        avg_ms: string | null;
        previous: string;
        today: string;
      }>(sql`
        WITH e AS (${all})
        SELECT count(*) FILTER (WHERE created_at >= now() - ${r.interval}::interval)::text AS total,
               count(*) FILTER (WHERE created_at >= now() - ${r.interval}::interval AND level = 'error')::text AS error,
               count(*) FILTER (WHERE created_at >= now() - ${r.interval}::interval AND level = 'warning')::text AS warning,
               count(*) FILTER (WHERE created_at >= now() - ${r.interval}::interval AND level = 'info')::text AS info,
               count(*) FILTER (WHERE created_at >= now() - ${r.interval}::interval AND level = 'success')::text AS success,
               round(avg(duration_ms) FILTER (WHERE created_at >= now() - ${r.interval}::interval
                                              AND duration_ms IS NOT NULL))::text AS avg_ms,
               count(*) FILTER (WHERE created_at >= now() - 2 * ${r.interval}::interval
                                  AND created_at <  now() - ${r.interval}::interval)::text AS previous,
               count(*) FILTER (WHERE created_at >= current_date)::text AS today
          FROM e`),
      db.execute<{ source: string; total: string; error: string }>(sql`
        WITH e AS (${all})
        SELECT kind AS source, count(*)::text AS total, count(*) FILTER (WHERE level = 'error')::text AS error
          FROM e
         WHERE created_at >= now() - ${r.interval}::interval
         GROUP BY kind
         ORDER BY count(*) DESC`),
      db.execute<{ bucket: string; error: string; warning: string; info: string; success: string }>(sql`
        WITH e AS (${all})
        SELECT b.bucket AS bucket,
               count(e.id) FILTER (WHERE e.level = 'error')::text AS error,
               count(e.id) FILTER (WHERE e.level = 'warning')::text AS warning,
               count(e.id) FILTER (WHERE e.level = 'info')::text AS info,
               count(e.id) FILTER (WHERE e.level = 'success')::text AS success
          FROM ${buckets} AS b(bucket)
          LEFT JOIN e ON e.created_at >= b.bucket AND e.created_at < b.bucket + ${step}
         GROUP BY b.bucket
         ORDER BY b.bucket`),
    ]);

    const n = (v: string | null | undefined) => Number(v ?? 0);
    const t = totals.rows[0];
    return {
      range,
      unit: r.unit,
      total: n(t?.total),
      previousTotal: n(t?.previous),
      today: n(t?.today),
      avgDurationMs: t?.avg_ms == null ? null : n(t.avg_ms),
      byLevel: { error: n(t?.error), warning: n(t?.warning), info: n(t?.info), success: n(t?.success) },
      bySource: bySource.rows.map((s) => ({ source: s.source, total: n(s.total), errors: n(s.error) })),
      timeline: timeline.rows.map((b) => ({
        bucket: new Date(b.bucket).toISOString(),
        error: n(b.error),
        warning: n(b.warning),
        info: n(b.info),
        success: n(b.success),
      })),
    };
  });

  // The filtered log, newest first, for a CSV / JSON download built by the client.
  app.get("/logs/export", { preHandler: authenticate }, async (req) => {
    const f = parse(filterSchema, req);
    const rows = await db.execute<LogRow>(sql`
      SELECT * FROM (${entries(req.user.tenantId)}) e
       WHERE ${where(f)}
       ORDER BY created_at DESC, id DESC
       LIMIT ${EXPORT_LIMIT + 1}`);
    return {
      items: rows.rows.slice(0, EXPORT_LIMIT).map(toEntry),
      truncated: rows.rows.length > EXPORT_LIMIT,
      limit: EXPORT_LIMIT,
    };
  });
}
