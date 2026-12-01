import { sql, type SQL } from "drizzle-orm";

export type DashboardKind = "live" | "compare" | "visual" | "analytics" | "recorder";
export type DashboardOutcome = "passed" | "failed" | "running" | "queued" | "cancelled";

/**
 * Every test-like record of a tenant as one timeline, with each feature's own
 * statuses normalised to a shared outcome. `raw_status` keeps the feature's own
 * status and `extra` a few feature-specific facts, for the activity log.
 */
export function activity(tenantId: string): SQL {
  return sql`
    SELECT id, 'live' AS kind, url AS name, url, ARRAY[browser] AS browsers, user_id,
           CASE status WHEN 'closed' THEN 'passed' WHEN 'error' THEN 'failed' ELSE 'running' END AS outcome,
           status AS raw_status,
           duration_ms, error, created_at, -- the schema's startedAt maps to created_at
           jsonb_build_object('width', width, 'height', height) AS extra
      FROM live_sessions WHERE tenant_id = ${tenantId} AND kind = 'live'
    UNION ALL
    SELECT id, 'compare', url, url, browsers, user_id,
           CASE status WHEN 'error' THEN 'failed' WHEN 'active' THEN 'running' ELSE 'passed' END,
           status,
           (EXTRACT(EPOCH FROM (ended_at - created_at)) * 1000)::int, NULL, created_at,
           jsonb_build_object('width', width, 'height', height)
      FROM compare_groups WHERE tenant_id = ${tenantId}
    UNION ALL
    SELECT id, 'visual', url, url, browsers, user_id,
           CASE WHEN status = 'passed' THEN 'passed'
                WHEN status IN ('failed', 'error') THEN 'failed'
                WHEN status = 'queued' THEN 'queued' ELSE 'running' END,
           status,
           duration_ms, error, created_at,
           jsonb_build_object('fullPage', full_page, 'tolerance', tolerance, 'resolutions', resolutions)
      FROM visual_runs WHERE tenant_id = ${tenantId}
    UNION ALL
    SELECT id, 'analytics', url, url, browsers, user_id,
           CASE WHEN status IN ('passed', 'warning') THEN 'passed'
                WHEN status IN ('failed', 'error') THEN 'failed'
                WHEN status = 'queued' THEN 'queued' ELSE 'running' END,
           status,
           duration_ms, error, created_at,
           jsonb_build_object('maxPages', max_pages)
      FROM analytics_reports WHERE tenant_id = ${tenantId}
    UNION ALL
    SELECT id, 'recorder', test_name, NULL, ARRAY[browser], user_id,
           CASE WHEN status IN ('passed', 'flaky') THEN 'passed'
                WHEN status IN ('failed', 'error') THEN 'failed'
                WHEN status = 'queued' THEN 'queued'
                WHEN status = 'cancelled' THEN 'cancelled' ELSE 'running' END,
           status,
           duration_ms, error, created_at,
           jsonb_build_object('engine', engine, 'attempts', attempts, 'failureClass', failure_class,
                              'startUrl', test_snapshot->>'startUrl')
      FROM test_runs WHERE tenant_id = ${tenantId}`;
}

// A type alias (not an interface) so it satisfies db.execute's Record<string, unknown> row constraint.
export type ActivityRow = {
  id: string;
  kind: DashboardKind;
  name: string;
  url: string | null;
  browsers: string[];
  user_id: string;
  outcome: DashboardOutcome;
  raw_status: string;
  duration_ms: number | null;
  error: string | null;
  created_at: string;
  extra: Record<string, unknown>;
};
