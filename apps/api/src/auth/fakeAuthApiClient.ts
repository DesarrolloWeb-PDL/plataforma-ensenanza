/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * In-process stand-in for the auth-api client, used by integration tests
 * that already run with a fake db. Issues real HS256 tokens signed with
 * the shared test secret so requireAuth exercises the production path.
 */
import crypto from "node:crypto";

type FakeEnv = { JWT_ACCESS_SECRET: string };

type RegisterInput = { email: string; password: string; name?: string | undefined };
type LoginInput = { email: string; password: string };

export class AuthApiUnavailable extends Error {
  constructor(message = "auth-api unreachable (fake)") {
    super(message);
    this.name = "AuthApiUnavailable";
  }
}

function signAccessToken(env: FakeEnv, sub: string, email: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: "auth-api",
      aud: "api-clients",
      sub,
      email,
      role: "USER",
      iat: now,
      exp: now + 900,
    }),
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", env.JWT_ACCESS_SECRET)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${sig}`;
}

export function createFakeAuthApiClient() {
  const accounts = new Map<string, { password: string; name?: string | undefined }>();
  const refreshes = new Map<string, string>(); // refreshToken -> email
  const accessTokens = new Map<string, string>(); // accessToken -> email
  let seq = 0;

  function tokensFor(env: FakeEnv, email: string, name?: string) {
    const sub = `fake-auth-${email}`;
    const accessToken = signAccessToken(env, sub, email);
    const refreshToken = `fake-rt-${++seq}`;
    refreshes.set(refreshToken, email);
    accessTokens.set(accessToken, email);
    return { accessToken, refreshToken };
  }

  return {
    accounts,
    reset(): void {
      accounts.clear();
      refreshes.clear();
      accessTokens.clear();
      seq = 0;
    },

    async authApiRegister(env: FakeEnv, input: RegisterInput) {
      if (accounts.has(input.email)) {
        return { ok: false as const, status: 202, code: "email_taken" };
      }
      accounts.set(input.email, { password: input.password, name: input.name });
      return {
        ok: true as const,
        status: 201,
        tokens: tokensFor(env, input.email, input.name),
        raw: { user: { email: input.email, name: input.name } },
      };
    },

    async authApiLogin(env: FakeEnv, input: LoginInput) {
      const account = accounts.get(input.email);
      if (!account || account.password !== input.password) {
        return { ok: false as const, status: 401, code: "invalid_credentials" };
      }
      return {
        ok: true as const,
        status: 200,
        tokens: tokensFor(env, input.email, account.name),
        raw: { user: { email: input.email, name: account.name } },
      };
    },

    async authApiRefresh(env: FakeEnv, refreshToken: string) {
      const email = refreshes.get(refreshToken);
      if (!email) return { ok: false as const, status: 401, code: "invalid_refresh" };
      refreshes.delete(refreshToken); // single-use
      return {
        ok: true as const,
        status: 200,
        tokens: tokensFor(env, email, accounts.get(email)?.name),
        raw: {},
      };
    },

    async authApiLogout(_env: FakeEnv, refreshToken: string): Promise<void> {
      refreshes.delete(refreshToken);
    },

    async authApiMe(_env: FakeEnv, accessToken: string) {
      const email = accessTokens.get(accessToken);
      if (!email) return { name: null, email: null };
      return { name: accounts.get(email)?.name ?? null, email };
    },

    AuthApiUnavailable,
  };
}
