import type { z } from "zod";
import { badRequest } from "./errors.js";

export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw badRequest(`${where}${issue?.message ?? "Invalid request"}`);
  }
  return result.data;
}

export function limitParam(q: unknown, def = 20, max = 100): number {
  const n = Number((q as Record<string, unknown>)?.limit);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.floor(n)) : def;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function uuidParam(value: unknown, label = "id"): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) throw badRequest(`Invalid ${label}`);
  return value;
}
