import type { FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import type { Db } from "@plataforma/db";
import { users } from "@plataforma/db";
import type { Env } from "../env";
import type { PostHog } from "posthog-node";
import type { JwtPayload } from "./jwt";
import { verifyAccessToken } from "./jwt";
import { ERROR_CODES } from "@plataforma/shared";

declare module "fastify" {
  interface FastifyRequest {
    user?: JwtPayload;
  }
}

export interface AuthContext {
  env: Env;
  db: Db | undefined;
  posthog?: PostHog | undefined;
}

export function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
  details?: unknown,
): void {
  reply.code(statusCode).send({
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
  });
}

/**
 * Validates the auth-api access token (shared secret + iss/aud) and
 * enriches request.user with the local domain profile (role, locale,
 * consentStatus) looked up by authApiId. The local users.id is exposed
 * as `sub` so all downstream routes keep using local ids.
 */
export async function requireAuth(request: FastifyRequest, reply: FastifyReply, ctx: AuthContext): Promise<void> {
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
    sendError(reply, 401, ERROR_CODES.UNAUTHORIZED, "Falta o es inválido el encabezado de autorización");
    return;
  }

  const token = authorization.slice("Bearer ".length).trim();
  const claims = verifyAccessToken(token, ctx.env.JWT_ACCESS_SECRET);
  if (!claims) {
    sendError(reply, 401, ERROR_CODES.UNAUTHORIZED, "Token de acceso inválido o expirado");
    return;
  }

  if (!ctx.db) {
    sendError(reply, 503, ERROR_CODES.INTERNAL_ERROR, "La base de datos no está configurada");
    return;
  }

  const rows = await ctx.db.select().from(users).where(eq(users.authApiId, claims.sub)).limit(1);
  const profile = rows[0];
  if (!profile) {
    sendError(reply, 401, ERROR_CODES.UNAUTHORIZED, "Token de acceso inválido o expirado");
    return;
  }

  request.user = {
    sub: profile.id,
    role: profile.role as JwtPayload["role"],
    locale: profile.locale,
    type: "access",
    consentStatus: profile.consentStatus,
    email: profile.email,
    iat: claims.iat,
    exp: claims.exp,
  };
}

export function requireRole(ctx: AuthContext, ...roles: Array<JwtPayload["role"]>) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await requireAuth(request, reply, ctx);
    if (reply.sent) return;
    if (!request.user || !roles.includes(request.user.role)) {
      sendError(reply, 403, ERROR_CODES.FORBIDDEN, "Permisos insuficientes");
    }
  };
}

/** Resolve the local profile for a valid auth-api token, or undefined. */
export async function resolveProfile(
  ctx: AuthContext,
  authApiSub: string,
): Promise<(typeof users.$inferSelect) | undefined> {
  if (!ctx.db) return undefined;
  const rows = await ctx.db.select().from(users).where(eq(users.authApiId, authApiSub)).limit(1);
  return rows[0];
}
