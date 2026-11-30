import type { FastifyInstance } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../../db/client.js";
import { authenticate, requireRole, verifyToken, WRITERS } from "../../lib/auth.js";
import { BROWSERS, browserInfo, parseResolution } from "../../lib/browsers.js";
import { notFound, tooMany } from "../../lib/errors.js";
import { limitParam, parse, uuidParam } from "../../lib/http.js";
import { assertAllowedUrl } from "../../lib/urlGuard.js";
import { config } from "../../config.js";
import { sessions } from "./sessionManager.js";

const createSchema = z.object({
  url: z.string().min(1),
  browser: z.enum(BROWSERS),
  resolution: z.string().default("1366x768"),
});

export function serializeSession(row: typeof schema.liveSessions.$inferSelect) {
  const live = sessions.get(row.id);
  return {
    id: row.id,
    kind: row.kind,
    url: row.url,
    browser: row.browser,
    resolution: `${row.width}x${row.height}`,
    status: live ? "running" : row.status === "error" ? "failed" : row.status === "closed" ? "completed" : row.status,
    active: !!live,
    error: row.error,
    compareGroupId: row.compareGroupId,
    testId: row.testId,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    durationMs: live ? Date.now() - live.startedAt : row.durationMs,
  };
}

export function assertSessionCapacity(tenantId: string, needed: number): void {
  if (sessions.countForTenant(tenantId) + needed > config.MAX_LIVE_SESSIONS_PER_TENANT) {
    throw tooMany(`At most ${config.MAX_LIVE_SESSIONS_PER_TENANT} live browsers can run at once. Close a session and try again.`);
  }
}

export async function liveRoutes(app: FastifyInstance): Promise<void> {
  app.get("/browsers", { preHandler: authenticate }, async () => ({ items: await browserInfo() }));

  app.get("/live/sessions", { preHandler: authenticate }, async (req) => {
    const rows = await db
      .select()
      .from(schema.liveSessions)
      .where(and(eq(schema.liveSessions.tenantId, req.user.tenantId), eq(schema.liveSessions.kind, "live")))
      .orderBy(desc(schema.liveSessions.startedAt))
      .limit(limitParam(req.query));
    return { items: rows.map(serializeSession) };
  });

  app.post("/live/sessions", { preHandler: [authenticate, requireRole(WRITERS)] }, async (req, reply) => {
    const body = parse(createSchema, req.body);
    const url = await assertAllowedUrl(body.url);
    const viewport = parseResolution(body.resolution);
    assertSessionCapacity(req.user.tenantId, 1);
    const session = await sessions.create({
      tenantId: req.user.tenantId,
      userId: req.user.id,
      kind: "live",
      browser: body.browser,
      url,
      viewport,
    });
    const [row] = await db.select().from(schema.liveSessions).where(eq(schema.liveSessions.id, session.id));
    reply.code(201);
    return { session: serializeSession(row) };
  });

  app.get("/live/sessions/:id", { preHandler: authenticate }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    const [row] = await db
      .select()
      .from(schema.liveSessions)
      .where(and(eq(schema.liveSessions.id, id), eq(schema.liveSessions.tenantId, req.user.tenantId)));
    if (!row) throw notFound("Session not found");
    return { session: serializeSession(row) };
  });

  app.delete("/live/sessions/:id", { preHandler: [authenticate, requireRole(WRITERS)] }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    const s = sessions.get(id);
    if (!s || s.tenantId !== req.user.tenantId) throw notFound("Session is not running");
    await sessions.close(id, "Closed by user");
    return { ok: true };
  });

  // WebSocket stream: binary JPEG frames out, JSON input events in. Auth via ?token=.
  app.get("/live/sessions/:id/ws", { websocket: true }, async (socket, req) => {
    try {
      const user = await verifyToken(String((req.query as { token?: string }).token ?? ""));
      const s = sessions.get((req.params as { id: string }).id);
      if (!s || s.tenantId !== user.tenantId) {
        socket.send(JSON.stringify({ t: "closed", reason: "Session is not running" }));
        socket.close(4404, "not found");
        return;
      }
      // standard_user accounts may watch but not control the browser.
      s.attach(socket, user.role === "standard_user");
    } catch {
      socket.send(JSON.stringify({ t: "closed", reason: "Session is invalid or has expired" }));
      socket.close(4401, "unauthorized");
    }
  });
}
