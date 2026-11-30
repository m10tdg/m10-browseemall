// Selenium Grid 4 client: status via the GraphQL endpoint, node drain and session termination.
import { and, eq } from "drizzle-orm";
import { config } from "../../config.js";
import { db, schema } from "../../db/client.js";
import { decrypt } from "../../lib/crypto.js";
import { badRequest, notFound } from "../../lib/errors.js";

export const DEFAULT_GRID_ID = "default";

export interface GridRef {
  id: string;
  name: string;
  url: string;
  shared: boolean;
  registrationSecret?: string;
}

export async function listGridRefs(tenantId: string): Promise<GridRef[]> {
  const out: GridRef[] = [];
  if (config.SELENIUM_GRID_URL) {
    out.push({ id: DEFAULT_GRID_ID, name: config.SELENIUM_GRID_NAME, url: config.SELENIUM_GRID_URL, shared: true, registrationSecret: config.SELENIUM_REGISTRATION_SECRET });
  }
  const rows = await db.select().from(schema.grids).where(eq(schema.grids.tenantId, tenantId));
  for (const r of rows) {
    out.push({ id: r.id, name: r.name, url: r.url, shared: false, registrationSecret: r.registrationSecret ? decrypt(r.registrationSecret).toString() : undefined });
  }
  return out;
}

export async function getGridRef(tenantId: string, id: string): Promise<GridRef> {
  if (id === DEFAULT_GRID_ID) {
    if (!config.SELENIUM_GRID_URL) throw notFound("No default Selenium Grid is configured");
    return { id, name: config.SELENIUM_GRID_NAME, url: config.SELENIUM_GRID_URL, shared: true, registrationSecret: config.SELENIUM_REGISTRATION_SECRET };
  }
  const [r] = await db.select().from(schema.grids).where(and(eq(schema.grids.id, id), eq(schema.grids.tenantId, tenantId)));
  if (!r) throw notFound("Grid not found");
  return { id: r.id, name: r.name, url: r.url, shared: false, registrationSecret: r.registrationSecret ? decrypt(r.registrationSecret).toString() : undefined };
}

export async function resolveGridUrl(tenantId: string, id: string): Promise<string> {
  const g = await getGridRef(tenantId, id);
  return g.url.replace(/\/+$/, "");
}

const STATUS_QUERY = `{
  grid { uri totalSlots nodeCount maxSession sessionCount sessionQueueSize version }
  nodesInfo { nodes { id uri status maxSession slotCount sessionCount version stereotypes osInfo { name version arch } } }
  sessionsInfo { sessionQueueRequests sessions { id capabilities startTime uri nodeId sessionDurationMillis slot { id stereotype lastStarted } } }
}`;

export interface GridStatus {
  reachable: boolean;
  error?: string;
  version?: string;
  totalSlots: number;
  nodeCount: number;
  sessionCount: number;
  queueSize: number;
  maxSession: number;
  nodes: {
    id: string;
    uri: string;
    status: string;
    maxSession: number;
    slotCount: number;
    sessionCount: number;
    version: string;
    os: string;
    browsers: { name: string; version?: string; platform?: string; slots: number }[];
  }[];
  sessions: { id: string; nodeId: string; browser: string; browserVersion?: string; startTime: string; durationMs: number; name?: string }[];
}

async function fetchWithTimeout(url: string, init: RequestInit, ms = 8_000): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Status is polled by every open Selenium Grid tab; share one in-flight request per grid for a
// few seconds so a slow hub is not flooded with overlapping GraphQL queries.
const statusCache = new Map<string, { at: number; value: Promise<GridStatus> }>();
const STATUS_TTL_MS = 3_000;

export function gridStatus(url: string): Promise<GridStatus> {
  const hit = statusCache.get(url);
  if (hit && Date.now() - hit.at < STATUS_TTL_MS) return hit.value;
  const value = fetchGridStatus(url);
  statusCache.set(url, { at: Date.now(), value });
  // Keep the entry fresh from when the answer arrived, not when it was requested.
  void value.then(() => statusCache.set(url, { at: Date.now(), value }));
  return value;
}

async function fetchGridStatus(url: string): Promise<GridStatus> {
  const base = url.replace(/\/+$/, "");
  const empty: GridStatus = { reachable: false, totalSlots: 0, nodeCount: 0, sessionCount: 0, queueSize: 0, maxSession: 0, nodes: [], sessions: [] };
  try {
    const res = await fetchWithTimeout(`${base}/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: STATUS_QUERY }),
    }, 20_000);
    if (!res.ok) return { ...empty, error: `Grid answered HTTP ${res.status}` };
    const json = (await res.json()) as { data?: Record<string, any>; errors?: { message: string }[] };
    if (!json.data) return { ...empty, error: json.errors?.[0]?.message ?? "Unexpected GraphQL response" };
    const { grid, nodesInfo, sessionsInfo } = json.data;
    return {
      reachable: true,
      version: grid.version,
      totalSlots: grid.totalSlots,
      nodeCount: grid.nodeCount,
      sessionCount: grid.sessionCount,
      queueSize: grid.sessionQueueSize,
      maxSession: grid.maxSession,
      nodes: (nodesInfo.nodes as any[]).map((n) => {
        let stereotypes: { stereotype: Record<string, string>; slots: number }[] = [];
        try {
          stereotypes = JSON.parse(n.stereotypes);
        } catch {
          /* ignore */
        }
        return {
          id: n.id,
          uri: n.uri,
          status: n.status,
          maxSession: n.maxSession,
          slotCount: n.slotCount,
          sessionCount: n.sessionCount,
          version: n.version,
          os: [n.osInfo?.name, n.osInfo?.version].filter(Boolean).join(" "),
          browsers: stereotypes.map((s) => ({
            name: s.stereotype.browserName,
            version: s.stereotype.browserVersion,
            platform: s.stereotype.platformName,
            slots: s.slots,
          })),
        };
      }),
      sessions: (sessionsInfo.sessions as any[]).map((s) => {
        let caps: Record<string, any> = {};
        try {
          caps = JSON.parse(s.capabilities);
        } catch {
          /* ignore */
        }
        return {
          id: s.id,
          nodeId: s.nodeId,
          browser: caps.browserName ?? "unknown",
          browserVersion: caps.browserVersion,
          startTime: s.startTime,
          durationMs: Number(s.sessionDurationMillis) || 0,
          name: caps["se:name"],
        };
      }),
    };
  } catch (err) {
    return { ...empty, error: err instanceof Error ? (err.name === "AbortError" ? "Grid did not answer in time" : err.message) : String(err) };
  }
}

export async function drainNode(grid: GridRef, nodeId: string): Promise<void> {
  if (!grid.registrationSecret) throw badRequest("Draining a node requires the grid's registration secret");
  const res = await fetchWithTimeout(`${grid.url.replace(/\/+$/, "")}/se/grid/distributor/node/${encodeURIComponent(nodeId)}/drain`, {
    method: "POST",
    headers: { "X-REGISTRATION-SECRET": grid.registrationSecret },
  });
  if (!res.ok) throw badRequest(`Grid refused to drain the node (HTTP ${res.status})`);
}

export async function killSession(grid: GridRef, sessionId: string): Promise<void> {
  const res = await fetchWithTimeout(`${grid.url.replace(/\/+$/, "")}/session/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  if (!res.ok && res.status !== 404) throw badRequest(`Grid refused to end the session (HTTP ${res.status})`);
}
