// Cross-browser Compare: N synchronized live browsers + snapshot with pixel and layout differences.
import type { FastifyInstance } from "fastify";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../../db/client.js";
import { authenticate, requireRole, WRITERS } from "../../lib/auth.js";
import { BROWSERS, parseResolution } from "../../lib/browsers.js";
import { badRequest, notFound } from "../../lib/errors.js";
import { limitParam, parse, uuidParam } from "../../lib/http.js";
import { diffPng } from "../../lib/image.js";
import { putArtifact, signedUrl } from "../../lib/storage.js";
import { assertAllowedUrl } from "../../lib/urlGuard.js";
import { sessions } from "../live/sessionManager.js";
import { assertSessionCapacity, serializeSession } from "../live/routes.js";

const createSchema = z.object({
  url: z.string().min(1),
  browsers: z.array(z.enum(BROWSERS)).min(2, "Select at least 2 browsers").max(4),
  resolution: z.string().default("1366x768"),
});

interface LayoutNode {
  path: string;
  tag: string;
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
}

export interface LayoutDifference {
  path: string;
  tag: string;
  text?: string;
  kind: "moved" | "resized" | "missing" | "extra";
  reference?: Omit<LayoutNode, "path" | "tag" | "text">;
  actual?: Omit<LayoutNode, "path" | "tag" | "text">;
  magnitude: number;
}

/** Elements whose box differs by more than `tolerance` px between two browsers. */
export function layoutDiff(ref: LayoutNode[], other: LayoutNode[], tolerance = 4): LayoutDifference[] {
  const map = new Map(other.map((n) => [n.path, n]));
  const out: LayoutDifference[] = [];
  const box = (n: LayoutNode) => ({ x: n.x, y: n.y, width: n.width, height: n.height });
  for (const r of ref) {
    const o = map.get(r.path);
    map.delete(r.path);
    if (!o) {
      if (r.width * r.height >= 400) out.push({ path: r.path, tag: r.tag, text: r.text, kind: "missing", reference: box(r), magnitude: Math.sqrt(r.width * r.height) });
      continue;
    }
    const moved = Math.max(Math.abs(r.x - o.x), Math.abs(r.y - o.y));
    const resized = Math.max(Math.abs(r.width - o.width), Math.abs(r.height - o.height));
    if (moved > tolerance || resized > tolerance) {
      out.push({ path: r.path, tag: r.tag, text: r.text, kind: resized > tolerance ? "resized" : "moved", reference: box(r), actual: box(o), magnitude: Math.max(moved, resized) });
    }
  }
  for (const o of map.values()) {
    if (o.width * o.height >= 400) out.push({ path: o.path, tag: o.tag, text: o.text, kind: "extra", actual: box(o), magnitude: Math.sqrt(o.width * o.height) });
  }
  // Report the outermost differing elements first: children of a moved parent are noise.
  out.sort((a, b) => a.path.split("/").length - b.path.split("/").length || b.magnitude - a.magnitude);
  const roots: LayoutDifference[] = [];
  for (const d of out) {
    if (roots.some((r) => d.path.startsWith(r.path + "/") && r.kind === d.kind)) continue;
    roots.push(d);
    if (roots.length >= 100) break;
  }
  return roots.sort((a, b) => b.magnitude - a.magnitude);
}

interface StoredSnapshot {
  takenAt: string;
  reference: string;
  browsers: { browser: string; sessionId: string; imageKey: string; diffKey?: string; mismatchPct?: number; layoutDiffs?: LayoutDifference[]; url: string; error?: string }[];
}

function signSnapshot(s: StoredSnapshot | null) {
  if (!s) return null;
  return {
    ...s,
    browsers: s.browsers.map((b) => ({ ...b, imageUrl: signedUrl(b.imageKey), diffUrl: signedUrl(b.diffKey) })),
  };
}

async function loadGroup(tenantId: string, id: string) {
  const [group] = await db
    .select()
    .from(schema.compareGroups)
    .where(and(eq(schema.compareGroups.id, id), eq(schema.compareGroups.tenantId, tenantId)));
  if (!group) throw notFound("Comparison not found");
  const rows = await db.select().from(schema.liveSessions).where(eq(schema.liveSessions.compareGroupId, id));
  const order = new Map(group.browsers.map((b, i) => [b, i]));
  rows.sort((a, b) => (order.get(a.browser) ?? 0) - (order.get(b.browser) ?? 0));
  const active = rows.some((r) => sessions.get(r.id));
  return {
    id: group.id,
    url: group.url,
    browsers: group.browsers,
    resolution: `${group.width}x${group.height}`,
    status: active ? "running" : group.status === "active" ? "completed" : group.status,
    active,
    createdAt: group.createdAt,
    endedAt: group.endedAt,
    sessions: rows.map(serializeSession),
    snapshot: signSnapshot(group.snapshot as StoredSnapshot | null),
  };
}

export async function compareRoutes(app: FastifyInstance): Promise<void> {
  app.get("/compare", { preHandler: authenticate }, async (req) => {
    const rows = await db
      .select()
      .from(schema.compareGroups)
      .where(eq(schema.compareGroups.tenantId, req.user.tenantId))
      .orderBy(desc(schema.compareGroups.createdAt))
      .limit(limitParam(req.query));
    const ids = rows.map((r) => r.id);
    const live = ids.length
      ? await db.select({ id: schema.liveSessions.id, g: schema.liveSessions.compareGroupId }).from(schema.liveSessions).where(inArray(schema.liveSessions.compareGroupId, ids))
      : [];
    return {
      items: rows.map((g) => {
        const active = live.some((l) => l.g === g.id && sessions.get(l.id));
        const snap = g.snapshot as StoredSnapshot | null;
        const worst = snap ? Math.max(0, ...snap.browsers.map((b) => b.mismatchPct ?? 0)) : null;
        return {
          id: g.id,
          url: g.url,
          browsers: g.browsers,
          resolution: `${g.width}x${g.height}`,
          status: active ? "running" : g.status === "error" ? "failed" : "completed",
          active,
          maxMismatchPct: worst,
          createdAt: g.createdAt,
        };
      }),
    };
  });

  app.post("/compare", { preHandler: [authenticate, requireRole(WRITERS)] }, async (req, reply) => {
    const body = parse(createSchema, req.body);
    const browsers = Array.from(new Set(body.browsers));
    if (browsers.length < 2) throw badRequest("Select at least 2 different browsers");
    const url = await assertAllowedUrl(body.url);
    const viewport = parseResolution(body.resolution);
    assertSessionCapacity(req.user.tenantId, browsers.length);
    const [group] = await db
      .insert(schema.compareGroups)
      .values({ tenantId: req.user.tenantId, userId: req.user.id, url, browsers, width: viewport.width, height: viewport.height })
      .returning();
    const results = await Promise.allSettled(
      browsers.map((browser) =>
        sessions.create({ tenantId: req.user.tenantId, userId: req.user.id, kind: "compare", browser, url, viewport, compareGroupId: group.id }),
      ),
    );
    const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    if (failed.length === results.length) {
      await db.update(schema.compareGroups).set({ status: "error", endedAt: new Date() }).where(eq(schema.compareGroups.id, group.id));
      throw failed[0].reason;
    }
    reply.code(201);
    return {
      comparison: await loadGroup(req.user.tenantId, group.id),
      warnings: failed.map((f) => (f.reason instanceof Error ? f.reason.message : String(f.reason))),
    };
  });

  app.get("/compare/:id", { preHandler: authenticate }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    return { comparison: await loadGroup(req.user.tenantId, id) };
  });

  app.post("/compare/:id/snapshot", { preHandler: [authenticate, requireRole(WRITERS)] }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    const group = await loadGroup(req.user.tenantId, id);
    const live = group.sessions.map((s) => ({ row: s, session: sessions.get(s.id) })).filter((x) => x.session);
    if (live.length < 2) throw badRequest("At least two browsers must still be running to take a snapshot");
    const shots = await Promise.all(
      live.map(async ({ row, session }) => {
        try {
          const snap = await session!.snapshot();
          return { browser: row.browser, sessionId: row.id, ...snap };
        } catch (err) {
          return { browser: row.browser, sessionId: row.id, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
    const ref = shots.find((s) => "png" in s) as (typeof shots)[number] & { png: Buffer; layout: LayoutNode[]; url: string };
    if (!ref) throw badRequest("Could not capture any browser");
    const stored: StoredSnapshot = { takenAt: new Date().toISOString(), reference: ref.browser, browsers: [] };
    for (const s of shots) {
      if (!("png" in s) || !s.png) {
        stored.browsers.push({ browser: s.browser, sessionId: s.sessionId, imageKey: "", url: "", error: (s as { error?: string }).error });
        continue;
      }
      const imageKey = await putArtifact(req.user.tenantId, `compare/${id}`, s.png);
      const entry: StoredSnapshot["browsers"][number] = { browser: s.browser, sessionId: s.sessionId, imageKey, url: s.url };
      if (s !== ref) {
        const d = diffPng(ref.png, s.png);
        entry.diffKey = await putArtifact(req.user.tenantId, `compare/${id}`, d.diffPng);
        entry.mismatchPct = d.mismatchPct;
        entry.layoutDiffs = layoutDiff(ref.layout, s.layout as LayoutNode[]);
      }
      stored.browsers.push(entry);
    }
    await db.update(schema.compareGroups).set({ snapshot: stored }).where(eq(schema.compareGroups.id, id));
    return { snapshot: signSnapshot(stored) };
  });

  app.delete("/compare/:id", { preHandler: [authenticate, requireRole(WRITERS)] }, async (req) => {
    const id = uuidParam((req.params as { id: string }).id);
    const group = await loadGroup(req.user.tenantId, id);
    await Promise.all(group.sessions.map((s) => sessions.close(s.id, "Comparison ended")));
    await db.update(schema.compareGroups).set({ status: "closed", endedAt: new Date() }).where(eq(schema.compareGroups.id, id));
    return { ok: true };
  });
}
