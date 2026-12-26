import { timingSafeEqual, randomBytes } from "node:crypto";

const cookie = "__Host-folio";
const maxAge = 12 * 60 * 60;
const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "Content-Type": "text/html; charset=utf-8",
};

export function adminAccess(origin, password) {
  const host = new URL(origin);
  if (
    host.protocol !== "https:" ||
    origin !== host.origin ||
    !password ||
    password.length < 24
  )
    throw Error(
      "Configure an HTTPS admin origin and a strong Folio admin password",
    );
  const expected = Buffer.from(password);
  const sessions = new Map();
  function redirect(token, target) {
    return new Response(null, {
      status: 303,
      headers: {
        Location: target,
        "Cache-Control": "no-store",
        "Set-Cookie": `${cookie}=${token}; Path=/; Max-Age=${token ? maxAge : 0}; Secure; HttpOnly; SameSite=Strict`,
      },
    });
  }
  function valid(token) {
    return (sessions.get(token) || 0) > Date.now();
  }
  async function guard(req) {
    const url = new URL(req.url);
    const unsafe = req.method !== "GET" || req.headers.has("upgrade");
    if (
      url.host !== host.host ||
      (unsafe && req.headers.get("origin") !== origin)
    )
      return new Response("Forbidden", { status: 403 });
    const token = req.headers
      .get("cookie")
      ?.split(/;\s*/)
      .find((c) => c.startsWith(cookie + "="))
      ?.slice(cookie.length + 1);
    if (url.pathname === "/logout" && req.method === "POST") {
      sessions.delete(token);
      return redirect("", "/login");
    }
    if (url.pathname === "/login") {
      if (req.method === "GET")
        return new Response(Bun.file("web/login.html"), { headers });
      if (
        req.method !== "POST" ||
        !req.headers
          .get("content-type")
          ?.startsWith("application/x-www-form-urlencoded") ||
        Number(req.headers.get("content-length")) > 1024
      )
        return new Response("Invalid request", { status: 400 });
      const input = Buffer.from(
        new URLSearchParams(await req.text()).get("password") || "",
      );
      if (
        input.length !== expected.length ||
        !timingSafeEqual(input, expected)
      ) {
        await Bun.sleep(500);
        return new Response('Sign-in failed. <a href="/login">Try again</a>', {
          status: 401,
          headers,
        });
      }
      for (const key of sessions.keys()) if (!valid(key)) sessions.delete(key);
      const next = randomBytes(32).toString("base64url");
      sessions.set(next, Date.now() + maxAge * 1000);
      return redirect(next, "/");
    }
    if (valid(token)) return { valid: () => valid(token) };
    return url.pathname === "/" && !unsafe
      ? new Response(null, {
          status: 303,
          headers: { Location: "/login", "Cache-Control": "no-store" },
        })
      : new Response("Sign in to Folio", { status: 401 });
  }
  return guard;
}
