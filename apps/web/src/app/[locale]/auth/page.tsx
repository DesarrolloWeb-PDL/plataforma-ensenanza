"use client";

import { useTranslations } from "next-intl";
import { useState } from "react";

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

export default function AuthPage() {
  const t = useTranslations("auth");
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [birthDate, setBirthDate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const endpoint = mode === "login" ? "/auth/login" : "/auth/register";
      const body =
        mode === "login"
          ? { email, password }
          : { email, password, name, role: "student", birthDate: birthDate || null };
      const res = await fetch(`${API_BASE}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as {
        data?: {
          accessToken?: string;
          refreshToken?: string;
          tokens?: { accessToken?: string; refreshToken?: string };
          user?: { role?: string };
        };
        error?: { message?: string };
      };
      const data = json.data;
      const accessToken = data?.accessToken ?? data?.tokens?.accessToken;
      const refreshToken = data?.refreshToken ?? data?.tokens?.refreshToken;
      if (!res.ok || !data || !accessToken || !refreshToken) {
        throw new Error(json.error?.message ?? "No se pudo autenticar");
      }
      window.localStorage.setItem("accessToken", accessToken);
      window.localStorage.setItem("refreshToken", refreshToken);
      if (data?.user?.role) {
        window.localStorage.setItem("userRole", data.user.role);
      }
      let target = "/tracks";
      if (mode === "register" && birthDate) {
        const birth = new Date(birthDate);
        const now = new Date();
        let age = now.getFullYear() - birth.getFullYear();
        const monthDiff = now.getMonth() - birth.getMonth();
        if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < birth.getDate())) age -= 1;
        target = age < 13 ? "/tracks/bloques" : "/tracks/html5-ai";
      }
      window.location.href = target;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error desconocido");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main>
      <h1>{mode === "login" ? t("login") : t("register")}</h1>
      <form onSubmit={submit} style={{ display: "grid", gap: "1rem", maxWidth: 420 }}>
        {mode === "register" ? (
          <>
            <label>
              {t("name")}
              <input value={name} onChange={(e) => setName(e.target.value)} required />
            </label>
            <label>
              Fecha de nacimiento
              <input type="date" value={birthDate} onChange={(e) => setBirthDate(e.target.value)} required />
            </label>
          </>
        ) : null}
        <label>
          {t("email")}
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <label>
          {t("password")}
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={10} />
        </label>
        {error ? <p style={{ color: "#900", fontWeight: 700 }}>{error}</p> : null}
        <button type="submit" disabled={loading}>
          {loading ? t("loading") : mode === "login" ? t("submitLogin") : t("submitRegister")}
        </button>
      </form>
      <div style={{ maxWidth: 420, marginTop: "1rem", display: "grid", gap: "0.5rem" }}>
        <button
          type="button"
          onClick={() => {
            window.location.href = `${API_BASE}/auth/oauth/google`;
          }}
          style={{ padding: "0.6rem" }}
        >
          {t("oauthGoogle")}
        </button>
        <button
          type="button"
          onClick={() => {
            window.location.href = `${API_BASE}/auth/oauth/facebook`;
          }}
          style={{ padding: "0.6rem" }}
        >
          {t("oauthFacebook")}
        </button>
      </div>
      <p style={{ marginTop: "1rem" }}>
        {mode === "login" ? t("noAccount") : t("hasAccount")}{" "}
        <button
          type="button"
          onClick={() => setMode(mode === "login" ? "register" : "login")}
          style={{ background: "none", border: "none", boxShadow: "none", padding: 0, textDecoration: "underline", cursor: "pointer" }}
        >
          {mode === "login" ? t("signup") : t("signin")}
        </button>
      </p>
    </main>
  );
}