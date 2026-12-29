// Loopback stand-in for the external pages in the disposable CI pod.
// The Google pages use dummy states. The participant pairs with the real
// Folio server in this pod using the disposable Kind admin account.
import { notices } from "/app/meet/freefall.js";

if (process.env.GOOGLE_ACCOUNT_1_EMAIL !== "listener@example.invalid")
  throw Error("Requires the disposable Listener");

const file = (name) => Bun.file(import.meta.dir + "/" + name);
const html = (body) =>
  new Response(body, { headers: { "Content-Type": "text/html" } });
let missingKeyNotices = 0;

// The packaged extension expects its own HTTPS origin. Translate only the
// first-party origin to Kind's ingress, keeping the worker's Origin intact.
async function admin(req, path) {
  if (path === "/") return html("CI admin");
  if (
    ![
      "/login",
      "/invitations",
      "/invitations.js",
      "/invitation-devices",
      "/meet-invite",
    ].includes(path)
  )
    return new Response(null, { status: 404 });
  if (path === "/meet-invite" && req.headers.has("cookie"))
    return new Response(null, { status: 403 });
  const headers = new Headers({ host: "localhost:8443" });
  for (const name of [
    "origin",
    "cookie",
    "content-type",
    "authorization",
    "x-studio",
  ]) {
    if (req.headers.has(name)) headers.set(name, req.headers.get(name));
  }
  if (headers.get("origin") === "https://folio.syscd.space")
    headers.set("origin", "https://localhost:8443");
  return fetch("http://127.0.0.1:4781" + path, {
    method: req.method,
    headers,
    body: req.method === "POST" ? await req.arrayBuffer() : undefined,
    redirect: "manual",
  });
}

Bun.serve({
  hostname: "127.0.0.1",
  port: 9443,
  tls: { cert: file("cert.pem"), key: file("key.pem") },
  async fetch(req) {
    const { hostname, pathname, search } = new URL(req.url);
    if (hostname === "folio.syscd.space") return admin(req, pathname);
    if (hostname === "accounts.google.com")
      return html(`
        <div id="first"><input id="identifierId">
          <button id="identifierNext" onclick="first.hidden=true; second.hidden=false">Next</button>
        </div>
        <div id="second" hidden><input type="password">
          <button id="passwordNext" onclick="location.href='https://myaccount.google.com/'">Next</button>
        </div>`);
    if (hostname === "myaccount.google.com") return html("CI Listener");
    if (hostname === "meet.google.com") {
      if (pathname === "/aaa-bbbb-ccc" && search === "?participant=1")
        return new Response(file("participant.html"));
      if (pathname === "/aaa-bbbb-ccc" || pathname === "/ddd-eeee-fff")
        return new Response(file("call.html"));
      if (pathname === "/command.wav") return new Response(file("command.wav"));
      if (pathname === "/voice.wav") return new Response(file("voice.wav"));
      if (
        req.method === "POST" &&
        ["/stopped", "/presented", "/ended"].includes(pathname)
      ) {
        await Bun.write(file(pathname.slice(1)), String(Date.now()));
        return new Response("ok");
      }
      if (req.method === "POST" && pathname === "/unconfigured") {
        if ((await req.text()) === notices.unavailable)
          await Bun.write(file("unconfigured-" + ++missingKeyNotices), "ok");
        return new Response("ok");
      }
      if (req.method === "POST" && pathname === "/notice") {
        const text = await req.text();
        const name = Object.keys(notices).find((key) => notices[key] === text);
        if (!name) return new Response(null, { status: 400 });
        await Bun.write(file("notice-" + name), String(Date.now()));
        return new Response("ok");
      }
      if (req.method === "POST" && pathname === "/frame") {
        const image = new Uint8Array(await req.arrayBuffer());
        if (image.length < 1024 || image[0] !== 137)
          return new Response(null, { status: 400 });
        await Bun.write(file("frame.png"), image);
        await Bun.write(file("captured"), "ok");
        return new Response("ok");
      }
      if (pathname === "/phase") return new Response(file("phase"));
    }
    return new Response(null, { status: 404 });
  },
});
await Bun.write(file("phase"), "listen");
