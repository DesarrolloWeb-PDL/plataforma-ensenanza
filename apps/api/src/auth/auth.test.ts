import crypto from "node:crypto";

import { describe, expect, it } from "vitest";

import { hashPassword, verifyPassword } from "./password";
import { verifyAccessToken } from "./jwt";

const SECRET = "test-access-secret-test-access-secret";

/** Build an auth-api-shaped access token (HS256, iss=auth-api, aud=api-clients). */
function makeToken(
  overrides: Record<string, unknown> = {},
  secret: string = SECRET,
  headerOverride: Record<string, unknown> = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT", ...headerOverride };
  const payload = {
    iss: "auth-api",
    aud: "api-clients",
    sub: "cm0authapi001",
    email: "alice@example.com",
    role: "USER",
    iat: now,
    exp: now + 900,
    ...overrides,
  };
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${sig}`;
}

describe("auth utils", () => {
  it("hashes and verifies passwords", async () => {
    const hash = await hashPassword("secret123");
    expect(await verifyPassword("secret123", hash)).toBe(true);
    expect(await verifyPassword("wrong", hash)).toBe(false);
  });

  it("verifies valid auth-api access tokens", () => {
    const claims = verifyAccessToken(makeToken(), SECRET);
    expect(claims?.sub).toBe("cm0authapi001");
    expect(claims?.email).toBe("alice@example.com");
    expect(claims?.role).toBe("USER");
  });

  it("rejects a token signed with the wrong secret", () => {
    expect(verifyAccessToken(makeToken({}, "other-secret"), SECRET)).toBeNull();
  });

  it("rejects tokens without the auth-api issuer", () => {
    expect(verifyAccessToken(makeToken({ iss: undefined }), SECRET)).toBeNull();
  });

  it("rejects tokens with the wrong audience", () => {
    expect(verifyAccessToken(makeToken({ aud: "someone-else" }), SECRET)).toBeNull();
  });

  it("rejects expired tokens", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(verifyAccessToken(makeToken({ iat: now - 2000, exp: now - 60 }), SECRET)).toBeNull();
  });

  it("rejects tampered payloads", () => {
    const token = makeToken();
    const [h, , s] = token.split(".");
    const evil = Buffer.from(
      JSON.stringify({
        iss: "auth-api",
        aud: "api-clients",
        sub: "cm0authapi001",
        email: "attacker@example.com",
        role: "ADMIN",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 900,
      }),
    ).toString("base64url");
    expect(verifyAccessToken(`${h}.${evil}.${s}`, SECRET)).toBeNull();
  });

  it("rejects non-HS256 algorithms (alg confusion)", () => {
    expect(verifyAccessToken(makeToken({}, SECRET, { alg: "none" }), SECRET)).toBeNull();
  });

  it("rejects malformed tokens", () => {
    expect(verifyAccessToken("not-a-jwt", SECRET)).toBeNull();
    expect(verifyAccessToken("", SECRET)).toBeNull();
  });
});
