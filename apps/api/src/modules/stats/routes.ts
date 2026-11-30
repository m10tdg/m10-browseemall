import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { authenticate } from "../../lib/auth.js";

/** Totals across all BrowseEmAll features for the Test Environments overview cards. */
export async function statsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/stats", { preHandler: authenticate }, async (req) => {
    const t = req.user.tenantId;
    const { rows } = await db.execute<{
      total: string;
      today: string;
      passed: string;
      failed: string;
      avg_ms: string | null;
    }>(sql`
      WITH all_tests AS (
        SELECT created_at,
               CASE WHEN status = 'closed' THEN 'passed' WHEN status = 'error' THEN 'failed' ELSE 'running' END AS outcome,
               duration_ms
          FROM live_sessions WHERE tenant_id = ${t} AND kind = 'live'
        UNION ALL
        SELECT created_at, CASE WHEN status = 'error' THEN 'failed' ELSE 'passed' END, NULL
          FROM compare_groups WHERE tenant_id = ${t}
        UNION ALL
        SELECT created_at, CASE WHEN status = 'passed' THEN 'passed' WHEN status IN ('failed','error') THEN 'failed' ELSE 'running' END, duration_ms
          FROM visual_runs WHERE tenant_id = ${t}
        UNION ALL
        SELECT created_at, CASE WHEN status IN ('passed','warning') THEN 'passed' WHEN status IN ('failed','error') THEN 'failed' ELSE 'running' END, duration_ms
          FROM analytics_reports WHERE tenant_id = ${t}
        UNION ALL
        SELECT created_at, CASE WHEN status IN ('passed','flaky') THEN 'passed' WHEN status IN ('failed','error') THEN 'failed' ELSE 'running' END, duration_ms
          FROM test_runs WHERE tenant_id = ${t}
      )
      SELECT count(*)::text AS total,
             count(*) FILTER (WHERE created_at >= date_trunc('day', now()))::text AS today,
             count(*) FILTER (WHERE outcome = 'passed')::text AS passed,
             count(*) FILTER (WHERE outcome = 'failed')::text AS failed,
             avg(duration_ms)::text AS avg_ms
        FROM all_tests`);
    const r = rows[0];
    return {
      totalTests: Number(r?.total ?? 0),
      todayTests: Number(r?.today ?? 0),
      passed: Number(r?.passed ?? 0),
      failed: Number(r?.failed ?? 0),
      avgDurationSec: r?.avg_ms ? Math.round(Number(r.avg_ms) / 100) / 10 : 0,
    };
  });
}
