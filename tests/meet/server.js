// Loopback stand-in for the external pages in the disposable CI pod.
// No forms or credential handling. The buttons advance through dummy states.
if (process.env.GOOGLE_ACCOUNT_1_EMAIL !== "listener@example.invalid")
  throw Error("Requires the disposable Listener");

const file = (name) => Bun.file(import.meta.dir + "/" + name);
const html = (body) =>
  new Response(body, { headers: { "Content-Type": "text/html" } });

Bun.serve({
  hostname: "127.0.0.1",
  port: 9443,
  tls: { cert: file("cert.pem"), key: file("key.pem") },
  async fetch(req) {
    const { hostname, pathname } = new URL(req.url);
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
      if (pathname === "/aaa-bbbb-ccc") return new Response(file("call.html"));
      if (pathname === "/command.wav") return new Response(file("command.wav"));
      if (pathname === "/stopped" && req.method === "POST") {
        await Bun.write(file("stopped"), "ok");
        return new Response("ok");
      }
      if (pathname === "/phase") return new Response(file("phase"));
    }
    return new Response(null, { status: 404 });
  },
});
await Bun.write(file("phase"), "listen");
