import crypto from "node:crypto";

import type { Role } from "@plataforma/shared";

/**
 * Access tokens are now issued by the standalone auth-api service.
 * This module only VERIFIES them: HS256 with the shared secret
 * (platform JWT_ACCESS_SECRET === auth-api JWT_SECRET), plus the
 * `auth-api` issuer and `api-clients` audience claims.
 *
 * Domain claims (role, locale, consentStatus) are NOT in the token:
 * they are enriched from the local profile by requireAuth.
 */

export interface AccessClaims {
  /** auth-api user id (not the local users.id) */
  sub: string;
  email: string;
  role: "USER" | "ADMIN";
  iat: number;
  exp: number;
}

/** Downstream shape consumed by routes: domain data filled by requireAuth. */
export interface JwtPayload {
  /** local users.id */
  sub: string;
  role: Role;
  locale: string;
  type: "access";
  consentStatus?: string;
  email?: string;
  iat: number;
  exp: number;
}

function base64UrlDecode(value: string): string {
  return Buffer.from(value, "base64url").toString("utf8");
}

export function verifyAccessToken(token: string, secret: string): AccessClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [encodedHeader, encodedPayload, signature] = parts;
  if (!encodedHeader || !encodedPayload || !signature) return null;

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${encodedHeader}.${encodedPayload}`)
    .digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(signature, "base64url");
  } catch {
    return null;
  }
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return null;
  }

  try {
    const header = JSON.parse(base64UrlDecode(encodedHeader)) as { alg?: string };
    if (header.alg !== "HS256") return null;

    const payload = JSON.parse(base64UrlDecode(encodedPayload)) as Partial<AccessClaims> & {
      iss?: string;
      aud?: string | string[];
    };
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.sub !== "string" || typeof payload.email !== "string") return null;
    if (payload.iss !== "auth-api") return null;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes("api-clients")) return null;
    if (typeof payload.exp !== "number" || payload.exp < now) return null;
    if (typeof payload.iat !== "number") return null;

    return {
      sub: payload.sub,
      email: payload.email,
      role: payload.role === "ADMIN" ? "ADMIN" : "USER",
      iat: payload.iat,
      exp: payload.exp,
    };
  } catch {
    return null;
  }
}
