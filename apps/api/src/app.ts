import Fastify, { type FastifyError } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import path from "node:path";
import { config } from "./config.js";
import { pool } from "./db/client.js";
import { HttpError } from "./lib/errors.js";
import { getArtifact, verifySignature } from "./lib/storage.js";
import { analyticsRoutes } from "./modules/analytics/routes.js";
import { compareRoutes } from "./modules/compare/routes.js";
import { gridRoutes } from "./modules/grid/routes.js";
import { liveRoutes } from "./modules/live/routes.js";
import { recorderRoutes } from "./modules/recorder/routes.js";
import { dashboardRoutes } from "./modules/dashboard/routes.js";
import { logsRoutes } from "./modules/logs/routes.js";
import { statsRoutes } from "./modules/stats/routes.js";
import { visualRoutes } from "./modules/visual/routes.js";

const CONTENT_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".json": "application/json" };

export async function buildApp() {
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      // WebSocket clients authenticate with ?token=<jwt>; never write tokens to the logs.
      serializers: {
        req: (req: { method: string; url: string; hostname?: string; ip?: string }) => ({
          method: req.method,
          url: req.url.replace(/([?&]token=)[^&]*/gi, "$1[redacted]"),
          host: req.hostname,
          remoteAddress: req.ip,
        }),
      },
      transport: process.env.NODE_ENV === "production" ? undefined : { target: "pino-pretty", options: { singleLine: true, ignore: "pid,hostname" } },
    },
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: true,
  });

  await app.register(cors, {
    origin: config.CORS_ORIGIN === "*" ? true : config.CORS_ORIGIN.split(",").map((s) => s.trim()),
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  });
  await app.register(rateLimit, { max: 600, timeWindow: "1 minute", allowList: (req) => req.url.startsWith("/artifacts/") });
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });

  // Same error shape as the other M10 services: { error: string }.
  app.setErrorHandler((err: FastifyError | HttpError, req, reply) => {
    const status = err instanceof HttpError ? err.statusCode : (err.statusCode ?? 500);
    if (status >= 500) req.log.error(err);
    reply.status(status).send({ error: status >= 500 ? "Request failed" : err.message });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: "Not found" }));

  app.get("/health", async () => {
    await pool.query("select 1");
    return { status: "ok", service: "browseemall-service" };
  });

  // Signed artifact downloads (screenshots, diffs). No bearer token: <img> tags cannot send one.
  app.get("/artifacts/*", async (req, reply) => {
    const key = (req.params as { "*": string })["*"];
    const q = req.query as { exp?: string; sig?: string };
    if (!verifySignature(key, Number(q.exp), String(q.sig ?? ""))) return reply.status(403).send({ error: "Link is invalid or has expired" });
    const data = await getArtifact(key).catch(() => null);
    if (!data) return reply.status(404).send({ error: "Not found" });
    reply.header("Cache-Control", "private, max-age=3600");
    reply.type(CONTENT_TYPES[path.extname(key).toLowerCase()] ?? "application/octet-stream");
    return reply.send(data);
  });

  await app.register(statsRoutes);
  await app.register(dashboardRoutes);
  await app.register(logsRoutes);
  await app.register(liveRoutes);
  await app.register(compareRoutes);
  await app.register(visualRoutes);
  await app.register(analyticsRoutes);
  await app.register(recorderRoutes);
  await app.register(gridRoutes);
  return app;
}
