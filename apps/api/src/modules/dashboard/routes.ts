import type { FastifyInstance } from "fastify";
import { sql, type SQL } from "drizzle-orm";
import { db } from "../../db/client.js";
import { authenticate } from "../../lib/auth.js";
import { browserInfo } from "../../lib/browsers.js";
import { gridStatus, listGridRefs } from "../grid/client.js";

const TREND_DAYS = 14;
const RECENT_LIMIT = 8;
const FAILURE_LIMIT = 6;
const TOP_USER_LIMIT = 5;
const TOP_USER_WINDOW_DAYS = 30;

export type DashboardKind = "live" | "compare" | "visual" | "analytics" | "recorder";
export type DashboardOutcome = "passed" | "failed" | "running" | "queued" | "cancelled";

/**
 * Every test-like record of a tenant as one timeline, with each feature's own
 * statuses normalised to a shared outcome.
 */
function activity(tenantId: string): SQL {
  return sql`
    SELECT id, 'live' AS kind, url AS name, url, ARRAY[browser] AS browsers, user_id,
           CASE status WHEN 'closed' THEN 'passed' WHEN 'error' THEN 'failed' ELSE 'running' END AS outcome,
           duration_ms, error, created_at -- the schema's startedAt maps to created_at
      FROM live_sessions WHERE tenant_id = ${tenantId} AND kind = 'live'
    UNION ALL
    SELECT id, 'compare', url, url, browsers, user_id,
           CASE status WHEN 'error' THEN 'failed' WHEN 'active' THEN 'running' ELSE 'passed' END,
           (EXTRACT(EPOCH FROM (ended_at - created_at)) * 1000)::int, NULL, created_at
      FROM compare_groups WHERE tenant_id = ${tenantId}
    UNION ALL
    SELECT id, 'visual', url, url, browsers, user_id,
           CASE WHEN status = 'passed' THEN 'passed'
                WHEN status IN ('failed', 'error') THEN 'failed'
                WHEN status = 'queued' THEN 'queued' ELSE 'running' END,
           duration_ms, error, created_at
      FROM visual_runs WHERE tenant_id = ${tenantId}
    UNION ALL
    SELECT id, 'analytics', url, url, browsers, user_id,
           CASE WHEN status IN ('passed', 'warning') THEN 'passed'
                WHEN status IN ('failed', 'error') THEN 'failed'
                WHEN status = 'queued' THEN 'queued' ELSE 'running' END,
           duration_ms, error, created_at
      FROM analytics_reports WHERE tenant_id = ${tenantId}
    UNION ALL
    SELECT id, 'recorder', test_name, NULL, ARRAY[browser], user_id,
           CASE WHEN status IN ('passed', 'flaky') THEN 'passed'
                WHEN status IN ('failed', 'error') THEN 'failed'
                WHEN status = 'queued' THEN 'queued'
                WHEN status = 'cancelled' THEN 'cancelled' ELSE 'running' END,
           duration_ms, error, created_at
      FROM test_runs WHERE tenant_id = ${tenantId}`;
}

// A type alias (not an interface) so it satisfies db.execute's Record<string, unknown> row constraint.
type ActivityRow = {
  id: string;
  kind: DashboardKind;
  name: string;
  url: string | null;
  browsers: string[];
  user_id: string;
  outcome: DashboardOutcome;
  duration_ms: number | null;
  error: string | null;
  created_at: string;
};

const toItem = (r: ActivityRow) => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  url: r.url,
  browsers: r.browsers,
  userId: r.user_id,
  status: r.outcome,
  durationMs: r.duration_ms,
  error: r.error,
  createdAt: new Date(r.created_at).toISOString(),
});

/** Everything the tenant admin dashboard shows, in one round trip. */
export async function dashboardRoutes(app: FastifyInstance): Promise<void> {
  app.get("/dashboard", { preHandler: authenticate }, async (req) => {
    const t = req.user.tenantId;
    const all = activity(t);

    const [overview, trend, recent, failures, topUsers, busy, browsers, grids] = await Promise.all([
      db.execute<{
        total: string;
        passed: string;
        failed: string;
        running: string;
        queued: string;
        this_week: string;
        last_week: string;
        passed_this_week: string;
        failed_this_week: string;
      }>(sql`
        WITH a AS (${all})
        SELECT count(*)::text AS total,
               count(*) FILTER (WHERE outcome = 'passed')::text AS passed,
               count(*) FILTER (WHERE outcome = 'failed')::text AS failed,
               count(*) FILTER (WHERE outcome = 'running')::text AS running,
               count(*) FILTER (WHERE outcome = 'queued')::text AS queued,
               count(*) FILTER (WHERE created_at >= now() - interval '7 days')::text AS this_week,
               count(*) FILTER (WHERE created_at >= now() - interval '14 days'
                                  AND created_at <  now() - interval '7 days')::text AS last_week,
               count(*) FILTER (WHERE outcome = 'passed' AND created_at >= now() - interval '7 days')::text AS passed_this_week,
               count(*) FILTER (WHERE outcome = 'failed' AND created_at >= now() - interval '7 days')::text AS failed_this_week
          FROM a`),
      db.execute<{ day: string; passed: string; failed: string }>(sql`
        WITH a AS (${all})
        SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
               count(a.id) FILTER (WHERE a.outcome = 'passed')::text AS passed,
               count(a.id) FILTER (WHERE a.outcome = 'failed')::text AS failed
          FROM generate_series(current_date - ${TREND_DAYS - 1}::int, current_date, interval '1 day') AS d(day)
          LEFT JOIN a ON a.created_at >= d.day AND a.created_at < d.day + interval '1 day'
         GROUP BY d.day
         ORDER BY d.day`),
      db.execute<ActivityRow>(sql`
        WITH a AS (${all})
        SELECT * FROM a ORDER BY created_at DESC LIMIT ${RECENT_LIMIT}`),
      db.execute<ActivityRow>(sql`
        WITH a AS (${all})
        SELECT * FROM a
         WHERE outcome = 'failed' AND created_at >= now() - interval '7 days'
         ORDER BY created_at DESC LIMIT ${FAILURE_LIMIT}`),
      db.execute<{ user_id: string; tests: string; passed: string }>(sql`
        WITH a AS (${all})
        SELECT user_id,
               count(*)::text AS tests,
               count(*) FILTER (WHERE outcome = 'passed')::text AS passed
          FROM a
         WHERE created_at >= now() - ${TOP_USER_WINDOW_DAYS}::int * interval '1 day'
         GROUP BY user_id
         ORDER BY count(*) DESC
         LIMIT ${TOP_USER_LIMIT}`),
      db.execute<{ browser: string; active: string }>(sql`
        WITH a AS (${all})
        SELECT b AS browser, count(*)::text AS active
          FROM a, unnest(a.browsers) AS b
         WHERE outcome = 'running'
         GROUP BY b`),
      browserInfo(),
      listGridRefs(t).then((refs) =>
        Promise.all(refs.map(async (g) => ({ id: g.id, name: g.name, shared: g.shared, status: await gridStatus(g.url) }))),
      ),
    ]);

    const o = overview.rows[0];
    const n = (v: string | undefined) => Number(v ?? 0);
    const activeByBrowser = new Map(busy.rows.map((r) => [r.browser, n(r.active)]));

    return {
      overview: {
        total: n(o?.total),
        passed: n(o?.passed),
        failed: n(o?.failed),
        running: n(o?.running),
        queued: n(o?.queued),
        thisWeek: n(o?.this_week),
        lastWeek: n(o?.last_week),
        passedThisWeek: n(o?.passed_this_week),
        failedThisWeek: n(o?.failed_this_week),
      },
      trend: trend.rows.map((r) => ({ date: r.day, passed: n(r.passed), failed: n(r.failed) })),
      recent: recent.rows.map(toItem),
      failures: failures.rows.map(toItem),
      topUsers: topUsers.rows.map((r) => ({ userId: r.user_id, tests: n(r.tests), passed: n(r.passed) })),
      environments: {
        browsers: browsers.map((b) => ({
          name: b.name,
          label: b.label,
          available: b.available,
          version: b.version ?? null,
          active: activeByBrowser.get(b.name) ?? 0,
        })),
        grids: grids.map((g) => ({
          id: g.id,
          name: g.name,
          shared: g.shared,
          reachable: g.status.reachable,
          sessionCount: g.status.sessionCount,
          totalSlots: g.status.totalSlots,
          queueSize: g.status.queueSize,
          nodeCount: g.status.nodeCount,
        })),
      },
    };
  });
}
