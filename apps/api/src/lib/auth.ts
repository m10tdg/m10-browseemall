// Verifies tenant JWTs issued by the M10 auth-service (HS256, aud=m10-tenant, iss=m10-auth-service).
import type { FastifyReply, FastifyRequest } from "fastify";
import { jwtVerify } from "jose";
import { config } from "../config.js";
import { forbidden, unauthorized } from "./errors.js";

export type Role = "admin" | "test_engineer" | "developer" | "standard_user";

export interface AuthUser {
  id: string;
  tenantId: string;
  role: Role;
}

declare module "fastify" {
  interface FastifyRequest {
    user: AuthUser;
  }
}

const secret = new TextEncoder().encode(config.JWT_SECRET);

export async function verifyToken(token: string): Promise<AuthUser> {
  try {
    const { payload } = await jwtVerify(token, secret, {
      issuer: config.JWT_ISSUER,
      audience: config.JWT_AUDIENCE,
      algorithms: ["HS256"],
    });
    const tenantId = payload.tenantId;
    if (typeof payload.sub !== "string" || typeof tenantId !== "string") throw new Error("missing claims");
    return { id: payload.sub, tenantId, role: (payload.role as Role) ?? "standard_user" };
  } catch {
    throw unauthorized("Session is invalid or has expired");
  }
}

export function bearer(req: FastifyRequest): string | null {
  const [scheme, token] = (req.headers.authorization ?? "").split(" ");
  if (scheme === "Bearer" && token) return token;
  // WebSocket clients cannot set headers; they pass the token as a query parameter.
  const q = (req.query as Record<string, unknown> | undefined)?.token;
  return typeof q === "string" && q ? q : null;
}

export async function authenticate(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const token = bearer(req);
  if (!token) throw unauthorized();
  req.user = await verifyToken(token);
}

/** Roles allowed to create or change tests, runs and sessions. */
export const WRITERS: Role[] = ["admin", "test_engineer", "developer"];

export function requireRole(roles: Role[]) {
  return async (req: FastifyRequest) => {
    if (!roles.includes(req.user.role)) throw forbidden();
  };
}
