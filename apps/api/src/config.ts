import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : ["1", "true", "yes", "on"].includes(v.toLowerCase())));

const schema = z.object({
  PORT: z.coerce.number().default(4007),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z.string().default("postgres://m10:m10-browseemall@localhost:5433/m10_browseemall"),
  JWT_SECRET: z.string().min(1, "JWT_SECRET is required (same secret as auth-service)"),
  JWT_ISSUER: z.string().default("m10-auth-service"),
  JWT_AUDIENCE: z.string().default("m10-tenant"),
  CORS_ORIGIN: z.string().default("*"),
  /** Public base URL of this service, used for signed artifact links (defaults to request origin). */
  PUBLIC_URL: z.string().optional(),
  ARTIFACT_SECRET: z.string().optional(),
  STORAGE_DIR: z.string().default(path.resolve(process.cwd(), "storage")),
  /** Key for encrypting saved browser session state (H2). Defaults to a key derived from JWT_SECRET. */
  STATE_ENCRYPTION_KEY: z.string().optional(),
  RUN_WORKERS: bool(true),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  MAX_LIVE_SESSIONS_PER_TENANT: z.coerce.number().int().min(1).default(6),
  LIVE_IDLE_TIMEOUT_SEC: z.coerce.number().int().min(30).default(600),
  LIVE_MAX_DURATION_SEC: z.coerce.number().int().min(60).default(3600),
  /** Use the installed Google Chrome instead of Playwright's Chromium for "chrome". */
  CHROME_CHANNEL: z.string().optional(),
  /** Channel used for "edge". Empty disables Edge. */
  EDGE_CHANNEL: z.string().default("msedge"),
  HEADLESS: bool(true),
  /** Reject navigation to private/loopback addresses (SSRF protection for hosted deployments). */
  BLOCK_PRIVATE_NETWORKS: bool(false),
  /** Default Selenium Grid available to every tenant. */
  SELENIUM_GRID_URL: z.string().optional(),
  SELENIUM_GRID_NAME: z.string().default("M10 Grid"),
  SELENIUM_REGISTRATION_SECRET: z.string().optional(),
  LOG_LEVEL: z.string().default("info"),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("[bea-api] invalid configuration:", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  process.exit(1);
}

const env = parsed.data;
const derive = (label: string) => createHash("sha256").update(`${label}:${env.JWT_SECRET}`).digest();

export const config = {
  ...env,
  artifactKey: env.ARTIFACT_SECRET ? Buffer.from(env.ARTIFACT_SECRET) : derive("artifacts"),
  stateKey: env.STATE_ENCRYPTION_KEY ? createHash("sha256").update(env.STATE_ENCRYPTION_KEY).digest() : derive("session-state"),
};

export type Config = typeof config;
