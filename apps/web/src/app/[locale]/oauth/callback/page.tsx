"use client";

import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

/**
 * Landing page after the OAuth provider redirects back through auth-api:
 * auth-api appends the tokens as a URL fragment (#access_token=...&refresh_token=...).
 * We exchange them for the local domain profile and store them exactly like
 * the regular login flow does — same `{ data: { user, tokens } }` contract.
 */
export default function OAuthCallbackPage() {
  const t = useTranslations("auth");
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    const params = new URLSearchParams(window.location.hash.slice(1));
    const accessToken = params.get("access_token");
    const refreshToken = params.get("refresh_token");

    if (!accessToken || !refreshToken) {
      setError(t("oauthError"));
      return;
    }

    (async () => {
      try {
        const res = await fetch(`${API_BASE}/auth/oauth`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accessToken, refreshToken }),
        });
        const json = (await res.json()) as {
          data?: {
            tokens?: { accessToken?: string; refreshToken?: string };
            user?: { role?: string };
          };
          error?: { message?: string };
        };
        const data = json.data;
        const newAccess = data?.tokens?.accessToken;
        const newRefresh = data?.tokens?.refreshToken;
        if (!res.ok || !data || !newAccess || !newRefresh) {
          throw new Error(json.error?.message ?? t("oauthError"));
        }

        window.localStorage.setItem("accessToken", newAccess);
        window.localStorage.setItem("refreshToken", newRefresh);
        if (data.user?.role) {
          window.localStorage.setItem("userRole", data.user.role);
        }

        const role = data.user?.role;
        const target =
          role === "parent"
            ? "/dashboard/parent"
            : role === "teacher" || role === "admin"
              ? "/dashboard/teacher"
              : "/tracks";
        window.location.href = target;
      } catch (err) {
        setError(err instanceof Error ? err.message : t("oauthError"));
      }
    })();
  }, [t]);

  if (error) {
    return (
      <main>
        <h1>{t("oauthError")}</h1>
        <p>{error}</p>
        <a href="/auth">{t("signin")}</a>
      </main>
    );
  }

  return (
    <main>
      <p>{t("oauthPending")}</p>
    </main>
  );
}
