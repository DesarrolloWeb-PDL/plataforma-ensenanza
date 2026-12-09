import type { Env } from "../env";

/**
 * Server-side client for the standalone auth-api credential service.
 * The browser never talks to auth-api directly: every call happens here,
 * server-to-server, so no CORS change is required.
 */

export type AuthApiTokens = {
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt?: string;
};

export type AuthApiResult =
  | { ok: true; status: number; tokens: AuthApiTokens; raw: Record<string, unknown> }
  | { ok: false; status: number; code: string };

export class AuthApiUnavailable extends Error {
  constructor(message = "auth-api unreachable") {
    super(message);
    this.name = "AuthApiUnavailable";
  }
}

async function post(
  env: Env,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetch(`${env.AUTH_API_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  } catch {
    throw new AuthApiUnavailable();
  }
  let json: Record<string, unknown> = {};
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    // non-JSON body (e.g. 204) — keep empty object
  }
  return { status: res.status, json };
}

function tokensFrom(json: Record<string, unknown>): AuthApiTokens | null {
  if (typeof json.accessToken !== "string" || typeof json.refreshToken !== "string") {
    return null;
  }
  const tokens: AuthApiTokens = {
    accessToken: json.accessToken,
    refreshToken: json.refreshToken,
  };
  if (typeof json.refreshExpiresAt === "string") tokens.refreshExpiresAt = json.refreshExpiresAt;
  return tokens;
}

/** POST /register — 201 with tokens, 202 when the email already exists. */
export async function authApiRegister(
  env: Env,
  input: { email: string; password: string; name?: string },
): Promise<AuthApiResult> {
  const { status, json } = await post(env, "/register", input);
  if (status === 201) {
    const tokens = tokensFrom(json);
    if (tokens) return { ok: true, status, tokens, raw: json };
    return { ok: false, status: 502, code: "malformed_response" };
  }
  if (status === 202) return { ok: false, status, code: "email_taken" };
  if (status === 400) return { ok: false, status, code: "validation_error" };
  return { ok: false, status, code: "register_failed" };
}

/** POST /login — 200 with tokens, 401 invalid_credentials, 429 rate_limited. */
export async function authApiLogin(
  env: Env,
  input: { email: string; password: string },
  caller: { ip?: string | undefined; userAgent?: string | undefined } = {},
): Promise<AuthApiResult> {
  const { status, json } = await post(env, "/login", input, {
    ...(caller.ip ? { "x-forwarded-for": caller.ip } : {}),
    ...(caller.userAgent ? { "user-agent": caller.userAgent } : {}),
  });
  if (status === 200) {
    const tokens = tokensFrom(json);
    if (tokens) return { ok: true, status, tokens, raw: json };
    return { ok: false, status: 502, code: "malformed_response" };
  }
  if (status === 401) return { ok: false, status, code: "invalid_credentials" };
  if (status === 429) return { ok: false, status, code: "rate_limited" };
  return { ok: false, status, code: "login_failed" };
}

/** POST /refresh — rotates the opaque refresh token. */
export async function authApiRefresh(
  env: Env,
  refreshToken: string,
): Promise<AuthApiResult> {
  const { status, json } = await post(env, "/refresh", { refreshToken });
  if (status === 200) {
    const tokens = tokensFrom(json);
    if (tokens) return { ok: true, status, tokens, raw: json };
    return { ok: false, status: 502, code: "malformed_response" };
  }
  return { ok: false, status, code: status === 401 ? "invalid_refresh" : "refresh_failed" };
}

/** POST /logout — best-effort revocation of the presented session. */
export async function authApiLogout(env: Env, refreshToken: string): Promise<void> {
  try {
    await post(env, "/logout", { refreshToken });
  } catch {
    // best-effort: the access token expires on its own regardless
  }
}

/** GET /me — profile of the token's owner (used to provision OAuth profiles). */
export async function authApiMe(
  env: Env,
  accessToken: string,
): Promise<{ name: string | null; email: string | null }> {
  let res: Response;
  try {
    res = await fetch(`${env.AUTH_API_URL}/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch {
    throw new AuthApiUnavailable();
  }
  if (!res.ok) return { name: null, email: null };
  try {
    const json = (await res.json()) as { name?: unknown; email?: unknown };
    return {
      name: typeof json.name === "string" && json.name ? json.name : null,
      email: typeof json.email === "string" && json.email ? json.email : null,
    };
  } catch {
    return { name: null, email: null };
  }
}
