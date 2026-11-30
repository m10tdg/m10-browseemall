import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../../db/client.js";
import { authenticate, requireRole } from "../../lib/auth.js";
import { encrypt } from "../../lib/crypto.js";
import { notFound } from "../../lib/errors.js";
import { parse, uuidParam } from "../../lib/http.js";
import { drainNode, getGridRef, gridStatus, killSession, listGridRefs } from "./client.js";

const ADMIN = requireRole(["admin"]);

const createSchema = z.object({
  name: z.string().trim().min(1).max(80),
  url: z
    .string()
    .trim()
    .url()
    .refine((u) => /^https?:\/\//.test(u), "Grid URL must start with http:// or https://"),
  registrationSecret: z.string().max(200).optional(),
});

export async function gridRoutes(app: FastifyInstance): Promise<void> {
  app.get("/grids", { preHandler: authenticate }, async (req) => {
    const refs = await listGridRefs(req.user.tenantId);
    const statuses = await Promise.all(refs.map((g) => gridStatus(g.url)));
    return {
      items: refs.map((g, i) => ({
        id: g.id,
        name: g.name,
        url: g.url,
        shared: g.shared,
        canDrain: !!g.registrationSecret,
        status: statuses[i],
      })),
    };
  });

  app.post("/grids", { preHandler: [authenticate, ADMIN] }, async (req, reply) => {
    const body = parse(createSchema, req.body);
    const [row] = await db
      .insert(schema.grids)
      .values({
        tenantId: req.user.tenantId,
        name: body.name,
        url: body.url.replace(/\/+$/, ""),
        registrationSecret: body.registrationSecret ? encrypt(body.registrationSecret) : null,
      })
      .returning();
    reply.code(201);
    return { grid: { id: row.id, name: row.name, url: row.url, shared: false, canDrain: !!body.registrationSecret, status: await gridStatus(row.url) } };
  });

  app.delete("/grids/:id", { preHandler: [authenticate, ADMIN] }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    const res = await db.delete(schema.grids).where(and(eq(schema.grids.id, id), eq(schema.grids.tenantId, req.user.tenantId))).returning({ id: schema.grids.id });
    if (!res.length) throw notFound("Grid not found");
    return { ok: true };
  });

  app.get("/grids/:id/status", { preHandler: authenticate }, async (req) => {
    const g = await getGridRef(req.user.tenantId, (req.params as { id: string }).id);
    return { status: await gridStatus(g.url) };
  });

  app.post("/grids/:id/nodes/:nodeId/drain", { preHandler: [authenticate, ADMIN] }, async (req) => {
    const p = req.params as { id: string; nodeId: string };
    await drainNode(await getGridRef(req.user.tenantId, p.id), p.nodeId);
    return { ok: true };
  });

  app.delete("/grids/:id/sessions/:sessionId", { preHandler: [authenticate, ADMIN] }, async (req) => {
    const p = req.params as { id: string; sessionId: string };
    await killSession(await getGridRef(req.user.tenantId, p.id), p.sessionId);
    return { ok: true };
  });
}
