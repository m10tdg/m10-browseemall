import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../../db/client.js";
import { authenticate, requireRole, WRITERS } from "../../lib/auth.js";
import { BROWSERS } from "../../lib/browsers.js";
import { notFound } from "../../lib/errors.js";
import { limitParam, parse, uuidParam } from "../../lib/http.js";
import { enqueue, QUEUES } from "../../lib/queue.js";
import { assertAllowedUrl } from "../../lib/urlGuard.js";

const createSchema = z.object({
  url: z.string().min(1),
  browsers: z.array(z.enum(BROWSERS)).min(1).max(4),
  maxPages: z.number().int().min(1).max(20).default(1),
});

function serializeReport(r: typeof schema.analyticsReports.$inferSelect) {
  return {
    id: r.id,
    url: r.url,
    browsers: r.browsers,
    maxPages: r.maxPages,
    status: r.status,
    error: r.error,
    summary: r.summary,
    createdAt: r.createdAt,
    finishedAt: r.finishedAt,
    durationMs: r.durationMs,
  };
}

export async function analyticsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/analytics/reports", { preHandler: authenticate }, async (req) => {
    const rows = await db
      .select()
      .from(schema.analyticsReports)
      .where(eq(schema.analyticsReports.tenantId, req.user.tenantId))
      .orderBy(desc(schema.analyticsReports.createdAt))
      .limit(limitParam(req.query));
    return { items: rows.map(serializeReport) };
  });

  app.post("/analytics/reports", { preHandler: [authenticate, requireRole(WRITERS)] }, async (req, reply) => {
    const body = parse(createSchema, req.body);
    const url = await assertAllowedUrl(body.url);
    const [row] = await db
      .insert(schema.analyticsReports)
      .values({ tenantId: req.user.tenantId, userId: req.user.id, url, browsers: Array.from(new Set(body.browsers)), maxPages: body.maxPages })
      .returning();
    await enqueue(QUEUES.analytics, { id: row.id });
    reply.code(201);
    return { report: serializeReport(row) };
  });

  app.get("/analytics/reports/:id", { preHandler: authenticate }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    const [row] = await db
      .select()
      .from(schema.analyticsReports)
      .where(and(eq(schema.analyticsReports.id, id), eq(schema.analyticsReports.tenantId, req.user.tenantId)));
    if (!row) throw notFound("Report not found");
    const pages = await db.select().from(schema.analyticsPages).where(eq(schema.analyticsPages.reportId, id)).orderBy(asc(schema.analyticsPages.createdAt));
    return {
      report: serializeReport(row),
      pages: pages.map((p) => ({ id: p.id, url: p.url, httpStatus: p.httpStatus, vitals: p.vitals, issues: p.issues, score: p.score })),
    };
  });
}
