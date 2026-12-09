import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";

import { users, parentLinks } from "@plataforma/db";
import {
  ERROR_CODES,
  linkMinorSchema,
  loginSchema,
  refreshSchema,
  registerSchema,
  type AuthTokens,
  type Role,
  type User,
} from "@plataforma/shared";

import type { Env } from "../env";
import { AuthContext, requireAuth, sendError } from "./rbac";
import { verifyPassword } from "./password";
import { verifyAccessToken } from "./jwt";
import { authApiLogin, authApiLogout, authApiMe, authApiRefresh, authApiRegister, AuthApiUnavailable } from "./authApiClient";

function determineConsent(role: Role, birthDate: string | null): string {
  if (role !== "student") return "granted";
  if (!birthDate) return "pending";
  const birth = new Date(birthDate);
  const now = new Date();
  let age = now.getFullYear() - birth.getFullYear();
  const monthDiff = now.getMonth() - birth.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < birth.getDate())) age -= 1;
  return age < 13 ? "pending" : "granted";
}

function toUser(row: typeof users.$inferSelect): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role as Role,
    locale: row.locale,
    birthDate: row.birthDate ?? null,
    consentStatus: row.consentStatus,
    parentUserId: row.parentUserId ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function registerAuthRoutes(app: FastifyInstance, ctx: AuthContext): Promise<void> {
  const prefix = "/api/v1";

  app.post(`${prefix}/auth/register`, async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) {
      sendError(reply, 400, ERROR_CODES.VALIDATION_ERROR, "Datos de registro inválidos", parsed.error.flatten());
      return;
    }
    if (!ctx.db) {
      sendError(reply, 503, ERROR_CODES.INTERNAL_ERROR, "La base de datos no está configurada");
      return;
    }

    const { email, password, name, role, birthDate, locale } = parsed.data;
    const resolvedRole: Role = role ?? "student";

    const existing = await ctx.db.select().from(users).where(eq(users.email, email)).limit(1);
    if (existing.length > 0) {
      sendError(reply, 409, ERROR_CODES.CONFLICT, "El correo ya está registrado");
      return;
    }

    // Credentials are owned by the standalone auth-api service
    // (server-to-server call; the browser never reaches it directly).
    let registered;
    try {
      registered = await authApiRegister(ctx.env, { email, password, name });
    } catch (err) {
      if (err instanceof AuthApiUnavailable) {
        sendError(reply, 503, ERROR_CODES.INTERNAL_ERROR, "El servicio de autenticación no está disponible");
        return;
      }
      throw err;
    }
    if (!registered.ok) {
      if (registered.code === "email_taken") {
        sendError(reply, 409, ERROR_CODES.CONFLICT, "El correo ya está registrado");
      } else if (registered.code === "validation_error") {
        sendError(reply, 400, ERROR_CODES.VALIDATION_ERROR, "Datos de registro inválidos");
      } else {
        sendError(reply, 502, ERROR_CODES.INTERNAL_ERROR, "El servicio de autenticación no está disponible");
      }
      return;
    }

    const claims = verifyAccessToken(registered.tokens.accessToken, ctx.env.JWT_ACCESS_SECRET);
    if (!claims) {
      sendError(reply, 502, ERROR_CODES.INTERNAL_ERROR, "El servicio de autenticación no está disponible");
      return;
    }

    const [created] = await ctx.db
      .insert(users)
      .values({
        email,
        name,
        role: resolvedRole,
        locale: locale ?? "es",
        birthDate: birthDate ?? null,
        passwordHash: null, // passwords live in auth-api, never here
        authApiId: claims.sub,
        consentStatus: determineConsent(resolvedRole, birthDate ?? null),
      })
      .returning();

    if (!created) {
      sendError(reply, 500, ERROR_CODES.INTERNAL_ERROR, "No se pudo crear el usuario");
      return;
    }

    const tokens: AuthTokens = {
      accessToken: registered.tokens.accessToken,
      refreshToken: registered.tokens.refreshToken,
    };
    ctx.posthog?.capture({ distinctId: created.id, event: "signup", properties: { role: resolvedRole } });
    reply.code(201).send({ data: { user: toUser(created), tokens } });
  });

  app.post(`${prefix}/auth/login`, async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      sendError(reply, 400, ERROR_CODES.VALIDATION_ERROR, "Datos de inicio de sesión inválidos", parsed.error.flatten());
      return;
    }
    if (!ctx.db) {
      sendError(reply, 503, ERROR_CODES.INTERNAL_ERROR, "La base de datos no está configurada");
      return;
    }

    const { email, password } = parsed.data;
    const rows = await ctx.db.select().from(users).where(eq(users.email, email)).limit(1);
    const local = rows[0];

    let result;
    try {
      result = await authApiLogin(
        ctx.env,
        { email, password },
        { ip: request.ip, userAgent: request.headers["user-agent"] },
      );
    } catch (err) {
      if (err instanceof AuthApiUnavailable) {
        sendError(reply, 503, ERROR_CODES.INTERNAL_ERROR, "El servicio de autenticación no está disponible");
        return;
      }
      throw err;
    }

    let tokens: AuthTokens;
    let authSub: string;
    let nameFromAuth: string | null = null;

    if (result.ok) {
      const claims = verifyAccessToken(result.tokens.accessToken, ctx.env.JWT_ACCESS_SECRET);
      if (!claims) {
        sendError(reply, 502, ERROR_CODES.INTERNAL_ERROR, "El servicio de autenticación no está disponible");
        return;
      }
      tokens = { accessToken: result.tokens.accessToken, refreshToken: result.tokens.refreshToken };
      authSub = claims.sub;
      const authUser = result.raw.user as { name?: unknown } | undefined;
      if (typeof authUser?.name === "string" && authUser.name) nameFromAuth = authUser.name;
    } else if (
      result.code === "invalid_credentials" &&
      local?.passwordHash &&
      (await verifyPassword(password, local.passwordHash))
    ) {
      // Legacy bcrypt account: provision the credential owner in auth-api
      // transparently on first login (no temp passwords, no SMTP needed).
      let registered;
      try {
        registered = await authApiRegister(ctx.env, { email, password, name: local.name });
      } catch (err) {
        if (err instanceof AuthApiUnavailable) {
          sendError(reply, 503, ERROR_CODES.INTERNAL_ERROR, "El servicio de autenticación no está disponible");
          return;
        }
        throw err;
      }
      if (!registered.ok) {
        if (registered.code === "validation_error") {
          sendError(
            reply,
            400,
            ERROR_CODES.VALIDATION_ERROR,
            "La contraseña debe tener al menos 10 caracteres; contacta soporte para actualizarla",
          );
        } else {
          sendError(reply, 401, ERROR_CODES.UNAUTHORIZED, "Correo o contraseña inválidos");
        }
        return;
      }
      const claims = verifyAccessToken(registered.tokens.accessToken, ctx.env.JWT_ACCESS_SECRET);
      if (!claims) {
        sendError(reply, 502, ERROR_CODES.INTERNAL_ERROR, "El servicio de autenticación no está disponible");
        return;
      }
      tokens = { accessToken: registered.tokens.accessToken, refreshToken: registered.tokens.refreshToken };
      authSub = claims.sub;
      await ctx.db
        .update(users)
        .set({ authApiId: authSub, passwordHash: null, updatedAt: new Date() })
        .where(eq(users.id, local.id));
    } else if (result.code === "rate_limited") {
      sendError(reply, 429, ERROR_CODES.UNAUTHORIZED, "Demasiados intentos, inténtalo más tarde");
      return;
    } else {
      sendError(reply, 401, ERROR_CODES.UNAUTHORIZED, "Correo o contraseña inválidos");
      return;
    }

    // Resolve the local domain profile; provision a default one for
    // auth-api accounts that were created without a platform profile.
    let profile = local;
    if (!profile) {
      const bySub = await ctx.db.select().from(users).where(eq(users.authApiId, authSub)).limit(1);
      profile = bySub[0];
    }
    if (!profile) {
      const [created] = await ctx.db
        .insert(users)
        .values({
          email,
          name: nameFromAuth ?? email,
          role: "student",
          locale: "es",
          passwordHash: null,
          authApiId: authSub,
          consentStatus: determineConsent("student", null),
        })
        .returning();
      profile = created;
    } else if (!profile.authApiId) {
      await ctx.db
        .update(users)
        .set({ authApiId: authSub, updatedAt: new Date() })
        .where(eq(users.id, profile.id));
      profile = { ...profile, authApiId: authSub };
    }

    if (!profile) {
      sendError(reply, 500, ERROR_CODES.INTERNAL_ERROR, "No se pudo crear el usuario");
      return;
    }

    if (profile.consentStatus === "suspended" || profile.consentStatus === "revoked") {
      sendError(reply, 403, ERROR_CODES.FORBIDDEN, "La cuenta de usuario está suspendida");
      return;
    }

    reply.send({ data: { user: toUser(profile), tokens } });
  });

  app.post(`${prefix}/auth/refresh`, async (request, reply) => {
    const parsed = refreshSchema.safeParse(request.body);
    if (!parsed.success) {
      sendError(reply, 400, ERROR_CODES.VALIDATION_ERROR, "Datos de actualización inválidos", parsed.error.flatten());
      return;
    }
    if (!ctx.db) {
      sendError(reply, 503, ERROR_CODES.INTERNAL_ERROR, "La base de datos no está configurada");
      return;
    }

    // Opaque refresh token owned by auth-api: rotate server-side.
    let result;
    try {
      result = await authApiRefresh(ctx.env, parsed.data.refreshToken);
    } catch (err) {
      if (err instanceof AuthApiUnavailable) {
        sendError(reply, 503, ERROR_CODES.INTERNAL_ERROR, "El servicio de autenticación no está disponible");
        return;
      }
      throw err;
    }
    if (!result.ok) {
      sendError(reply, 401, ERROR_CODES.UNAUTHORIZED, "Token de actualización inválido o expirado");
      return;
    }

    const claims = verifyAccessToken(result.tokens.accessToken, ctx.env.JWT_ACCESS_SECRET);
    if (!claims) {
      sendError(reply, 502, ERROR_CODES.INTERNAL_ERROR, "El servicio de autenticación no está disponible");
      return;
    }

    const rows = await ctx.db.select().from(users).where(eq(users.authApiId, claims.sub)).limit(1);
    const user = rows[0];
    if (!user || user.consentStatus === "suspended" || user.consentStatus === "revoked") {
      sendError(reply, 401, ERROR_CODES.UNAUTHORIZED, "El usuario no está activo");
      return;
    }

    const tokens: AuthTokens = {
      accessToken: result.tokens.accessToken,
      refreshToken: result.tokens.refreshToken,
    };
    reply.send({ data: { user: toUser(user), tokens } });
  });

  app.post(`${prefix}/auth/logout`, async (request, reply) => {
    await requireAuth(request, reply, ctx);
    if (reply.sent) return;
    const body = request.body as { refreshToken?: string } | undefined;
    if (typeof body?.refreshToken === "string" && body.refreshToken) {
      await authApiLogout(ctx.env, body.refreshToken); // best-effort
    }
    reply.code(204).send();
  });

  // OAuth start: browser navigates here, we redirect to auth-api's consent
  // flow. auth-api then redirects back to FRONTEND_URL/oauth/callback with
  // the tokens in the URL fragment; that page calls POST /auth/oauth.
  app.get<{ Params: { provider: string } }>(
    `${prefix}/auth/oauth/:provider`,
    async (request, reply) => {
      const { provider } = request.params;
      if (provider !== "google" && provider !== "facebook") {
        sendError(reply, 404, ERROR_CODES.NOT_FOUND, "Proveedor no soportado");
        return;
      }
      reply.redirect(`${ctx.env.AUTH_API_URL}/auth/${provider}`);
    },
  );

  // Link OAuth tokens issued by auth-api to the local domain profile.
  app.post(`${prefix}/auth/oauth`, async (request, reply) => {
    const body = request.body as { accessToken?: unknown; refreshToken?: unknown } | undefined;
    if (typeof body?.accessToken !== "string" || typeof body?.refreshToken !== "string") {
      sendError(reply, 400, ERROR_CODES.VALIDATION_ERROR, "Datos de autenticación inválidos");
      return;
    }
    const claims = verifyAccessToken(body.accessToken, ctx.env.JWT_ACCESS_SECRET);
    if (!claims) {
      sendError(reply, 401, ERROR_CODES.UNAUTHORIZED, "Token de acceso inválido o expirado");
      return;
    }
    if (!ctx.db) {
      sendError(reply, 503, ERROR_CODES.INTERNAL_ERROR, "La base de datos no está configurada");
      return;
    }

    const authSub = claims.sub;
    const rows = await ctx.db.select().from(users).where(eq(users.authApiId, authSub)).limit(1);
    let profile = rows[0];

    if (!profile) {
      // Same email already has a local account: link it (the OAuth provider
      // just verified ownership of that address).
      const byEmail = await ctx.db.select().from(users).where(eq(users.email, claims.email)).limit(1);
      const existing = byEmail[0];
      if (existing) {
        await ctx.db
          .update(users)
          .set({ authApiId: authSub, updatedAt: new Date() })
          .where(eq(users.id, existing.id));
        profile = { ...existing, authApiId: authSub };
      } else {
        // First OAuth login: provision the default domain profile.
        let displayName: string;
        const fallbackName = claims.email.split("@")[0] ?? claims.email;
        try {
          const me = await authApiMe(ctx.env, body.accessToken);
          displayName = me.name ?? fallbackName;
        } catch (err) {
          if (err instanceof AuthApiUnavailable) {
            displayName = fallbackName;
          } else {
            throw err;
          }
        }
        const [created] = await ctx.db
          .insert(users)
          .values({
            email: claims.email,
            name: displayName,
            role: "student",
            locale: "es",
            passwordHash: null, // credentials live in auth-api
            authApiId: authSub,
            consentStatus: determineConsent("student", null),
          })
          .returning();
        profile = created;
      }
    }

    if (!profile) {
      sendError(reply, 500, ERROR_CODES.INTERNAL_ERROR, "No se pudo crear el usuario");
      return;
    }

    if (profile.consentStatus === "suspended" || profile.consentStatus === "revoked") {
      sendError(reply, 403, ERROR_CODES.FORBIDDEN, "La cuenta de usuario está suspendida");
      return;
    }

    const tokens: AuthTokens = {
      accessToken: body.accessToken,
      refreshToken: body.refreshToken,
    };
    reply.send({ data: { user: toUser(profile), tokens } });
  });

  app.get(`${prefix}/me`, async (request, reply) => {
    await requireAuth(request, reply, ctx);
    if (reply.sent) return;

    if (!ctx.db) {
      sendError(reply, 503, ERROR_CODES.INTERNAL_ERROR, "La base de datos no está configurada");
      return;
    }

    const rows = await ctx.db.select().from(users).where(eq(users.id, request.user!.sub)).limit(1);
    const user = rows[0];
    if (!user) {
      sendError(reply, 404, ERROR_CODES.NOT_FOUND, "Usuario no encontrado");
      return;
    }
    reply.send({ data: { user: toUser(user) } });
  });

  app.get(`${prefix}/protected`, async (request, reply) => {
    await requireAuth(request, reply, ctx);
    if (reply.sent) return;
    reply.send({ data: { message: "protected", role: request.user?.role } });
  });

  app.post(`${prefix}/consent`, async (request, reply) => {
    await requireAuth(request, reply, ctx);
    if (reply.sent) return;
    if (!request.user || (request.user.role !== "parent" && request.user.role !== "admin")) {
      sendError(reply, 403, ERROR_CODES.FORBIDDEN, "Solo padres o administradores pueden vincular menores");
      return;
    }
    const parsed = linkMinorSchema.safeParse(request.body);
    if (!parsed.success) {
      sendError(reply, 400, ERROR_CODES.VALIDATION_ERROR, "Datos de consentimiento inválidos", parsed.error.flatten());
      return;
    }
    if (!ctx.db) {
      sendError(reply, 503, ERROR_CODES.INTERNAL_ERROR, "La base de datos no está configurada");
      return;
    }

    const { parentId, childId, granted } = parsed.data;
    if (request.user.role !== "admin" && request.user.sub !== parentId) {
      sendError(reply, 403, ERROR_CODES.FORBIDDEN, "No se puede vincular un menor para otro padre");
      return;
    }

    const [parent] = await ctx.db.select().from(users).where(eq(users.id, parentId)).limit(1);
    const [child] = await ctx.db.select().from(users).where(eq(users.id, childId)).limit(1);
    if (!parent || !child) {
      sendError(reply, 404, ERROR_CODES.NOT_FOUND, "Padre o hijo no encontrado");
      return;
    }

    const consentGranted = granted ?? true;
    await ctx.db
      .update(users)
      .set({
        parentUserId: parentId,
        consentStatus: consentGranted ? "granted" : "pending",
        updatedAt: new Date(),
      })
      .where(eq(users.id, childId));

    const existingLinks = await ctx.db
      .select()
      .from(parentLinks)
      .where(eq(parentLinks.childId, childId))
      .limit(1);
    if (existingLinks.length > 0) {
      await ctx.db
        .update(parentLinks)
        .set({
          consentGrantedAt: consentGranted ? new Date() : null,
          revokedAt: consentGranted ? null : new Date(),
        })
        .where(eq(parentLinks.childId, childId));
    } else {
      await ctx.db.insert(parentLinks).values({
        parentId,
        childId,
        consentGrantedAt: consentGranted ? new Date() : null,
        revokedAt: consentGranted ? null : new Date(),
      });
    }

    reply.code(201).send({
      data: { parentId, childId, consentGranted },
    });
  });

  app.delete<{ Params: { childId: string } }>(`${prefix}/consent/:childId`, async (request, reply) => {
    await requireAuth(request, reply, ctx);
    if (reply.sent) return;
    if (!request.user || (request.user.role !== "parent" && request.user.role !== "admin")) {
      sendError(reply, 403, ERROR_CODES.FORBIDDEN, "Solo padres o administradores pueden revocar consentimiento");
      return;
    }
    if (!ctx.db) {
      sendError(reply, 503, ERROR_CODES.INTERNAL_ERROR, "La base de datos no está configurada");
      return;
    }

    const { childId } = request.params;
    const links = await ctx.db.select().from(parentLinks).where(eq(parentLinks.childId, childId)).limit(1);
    const link = links[0];
    if (!link) {
      sendError(reply, 404, ERROR_CODES.NOT_FOUND, "Vínculo parental no encontrado");
      return;
    }
    if (request.user.role !== "admin" && link.parentId !== request.user.sub) {
      sendError(reply, 403, ERROR_CODES.FORBIDDEN, "No se puede revocar el consentimiento del hijo de otro padre");
      return;
    }

    await ctx.db
      .update(parentLinks)
      .set({ revokedAt: new Date() })
      .where(eq(parentLinks.childId, childId));
    await ctx.db
      .update(users)
      .set({ consentStatus: "suspended", updatedAt: new Date() })
      .where(eq(users.id, childId));

    reply.code(204).send();
  });
}