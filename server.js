import { meetCode } from "./meet/session.js";
import {
  activeRoom,
  inviteService,
  meetingLock,
  pairBrowser,
} from "./meet/invite-service.js";
import { adminAccess } from "./admin.js";
import { desktopPool, desktopSockets, kubernetesPods } from "./desktops.js";
import {
  websocket,
  upgrade,
  meetOnly,
  status,
  connect,
  meetingTool,
  meetingVoice,
  disconnect,
  access,
} from "./runtime.js";
import { db, create, append, clock, saveDocument } from "./db.js";
await db.unsafe(await Bun.file("schema.sql").text()).simple();
const origin = process.env.FOLIO_ADMIN_ORIGIN;
const admin = origin && adminAccess(origin, process.env.FOLIO_ADMIN_PASSWORD);
const image = process.env.FOLIO_DESKTOP_IMAGE;
if (image && (!admin || !process.env.FOLIO_DESKTOP_NAMESPACE))
  throw Error(
    "Desktop pods require authenticated admin access and a dedicated namespace",
  );
const desktops =
  image &&
  desktopPool(
    kubernetesPods(process.env.FOLIO_DESKTOP_NAMESPACE),
    image,
    status,
  );
const hasGoogle = !!(
  process.env.GOOGLE_ACCOUNT_1_EMAIL && process.env.GOOGLE_ACCOUNT_1_PASSWORD
);
const lock = meetingLock();
const invite =
  admin &&
  desktops &&
  inviteService({
    db,
    origin,
    status,
    lock,
    enabled: () => hasGoogle && status("").enabled,
    connect: (room) => connect(room, desktops),
  });
if (desktops) {
  await desktops.reconcile();
  setInterval(desktops.reconcile, 5000).unref();
}

const json = Response.json;
const uiPaths = new Set([
  "/",
  "/app.js",
  "/voice.js",
  "/microphone.js",
  "/style.css",
]);
const error = (message, status = 400) => new Response(message, { status });
const invalidLink = () =>
  error(
    "Enter a meet.google.com or tel.meet link with a meeting code like abc-defg-hij.",
  );
const linkFor = (code) => (code ? "https://meet.google.com/" + code : null);
const linkChanged = () =>
  error("This meeting changed. Reopen it to check the latest link.", 409);
const occupied = () =>
  error("Folio is already connecting or in this Meet", 409);
const departureFailed = () =>
  error("Could not confirm departure. The link is unchanged.", 409);

function withCurrentRoom(m, action, target) {
  return lock([m.id, m.code, target], async () => {
    // Another admin could have moved or ended this workspace while we waited.
    const [current] = await db`
      select m.closed, l.code from meetings m
      left join meet_links l on l.meeting=m.id where m.id=${m.id}`;
    if (!current || current.closed) return error("Session ended", 409);
    if (current.code !== m.code) return linkChanged();
    return action();
  });
}

function changeMeeting(m, data) {
  const code = meetCode(data?.link);
  if (!code) return invalidLink();
  if (data.previous !== linkFor(m.code)) return linkChanged();
  if (!hasGoogle || !status("").enabled)
    return error("Google Meet is disabled on this server", 409);
  async function move() {
    if (code === m.code) return json(true);
    if (await activeRoom(db, code, status)) return occupied();
    const release = desktops.holdForMove(m.id);
    let moved = false;
    try {
      const prior = await disconnect(m.id);
      if (prior?.browserCloseFailed) return departureFailed();
      // Preserve the workspace, chat history and pod. Never keep a database
      // transaction open while the old Listener drains its final writes.
      const saved = m.code
        ? await db`update meet_links set code=${code}
            where meeting=${m.id} and code=${m.code} returning meeting`
        : await db`insert into meet_links(meeting,code) values(${m.id},${code})
            on conflict do nothing returning meeting`;
      if (!saved.length) return linkChanged();
      moved = true;
      if (prior?.running) await connect({ ...m, code }, desktops);
      return json(true);
    } catch {
      return error(
        moved
          ? "Link saved. Use Reconnect to join the new meeting."
          : "Could not change the meeting. Check the link and connection before retrying.",
        503,
      );
    } finally {
      release(moved);
    }
  }
  return withCurrentRoom(m, move, code);
}

const valid = (s, max = 500) =>
  typeof s === "string" && s.trim() && s.length <= max;
async function route(req, tailnet, server) {
  const url = new URL(req.url),
    path = url.pathname;
  let session;
  if (invite && path === "/meet-invite" && req.method === "POST")
    return invite(req);
  if (admin) {
    session = await admin(req);
    if (session instanceof Response) return session;
  } else if (tailnet) {
    if (
      !tailnet.some(
        ({ host, login }) =>
          url.host === host &&
          req.headers.get("Tailscale-User-Login") === login,
      ) ||
      (req.headers.has("origin") &&
        req.headers.get("origin") !== "https://" + url.host)
    )
      return error("Private Meet workspace", 403);
  } else if (!["127.0.0.1", "localhost"].includes(url.hostname))
    return error("Local demo only", 403);
  const onlyMeet = !desktops && (meetOnly || !!tailnet);
  if (
    onlyMeet &&
    !uiPaths.has(path) &&
    !["/runtime", "/meetings"].includes(path) &&
    !/^\/[0-9a-f-]{36}(?:\/(?:retry|close|notes|canvas|audio))?$/.test(path)
  )
    return error("Not found", 404);
  if (!admin && (path === "/call" || path === "/peer.js"))
    return new Response(
      Bun.file(path === "/call" ? "lab/room.html" : "lab/peer.js"),
      {
        headers: {
          "X-Frame-Options": "SAMEORIGIN",
          "Referrer-Policy": "no-referrer",
        },
      },
    );
  if (desktops && path === "/desktop.js")
    return new Response(Bun.file("web/desktop.js"), {
      headers: { "Cache-Control": "no-store" },
    });
  if (
    invite &&
    req.method === "GET" &&
    ["/invitations", "/invitations.js", "/folio-extension.zip"].includes(path)
  ) {
    const headers = {
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    };
    if (path === "/folio-extension.zip")
      headers["Content-Disposition"] =
        'attachment; filename="folio-extension.zip"';
    return new Response(
      Bun.file(path === "/invitations" ? "web/invitations.html" : "web" + path),
      { headers },
    );
  }
  if (uiPaths.has(path))
    return new Response(
      Bun.file("web" + (path === "/" ? "/index.html" : path)),
      {
        headers: {
          "Cache-Control": "no-store",
          "Content-Security-Policy":
            "default-src 'self'; connect-src 'self' ws://127.0.0.1:4781 ws://localhost:4781; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        },
      },
    );
  if (
    req.method === "POST" &&
    (req.headers.get("X-Studio") !== "1" ||
      (!tailnet &&
        !admin &&
        req.headers.has("origin") &&
        req.headers.get("origin") !== url.origin))
  )
    return error("Invalid origin", 403);
  if (invite && path === "/invitation-devices" && req.method === "POST")
    return pairBrowser(db, (await req.json()).op);
  if (path === "/runtime")
    return json({
      localCalls: status("").enabled,
      meetOnly: onlyMeet,
      desktops: !!desktops,
      admin: !!admin,
      google: hasGoogle,
    });
  if (path === "/meetings") {
    if (req.method === "GET")
      return json(
        await db`select id,title,source,closed from meetings where source='local' and (${!onlyMeet} or exists(select 1 from meet_links where meeting=meetings.id)) order by created desc`,
      );
    if (req.method !== "POST") return error("Method", 405);
    const { title, live, link } = await req.json();
    if (!valid(title, 100)) return error("Enter a title");
    const code = meetCode(link);
    if ((onlyMeet || link) && !code) return invalidLink();
    if (code && (!status("").enabled || (admin && !hasGoogle)))
      return error("Google Meet is disabled on this server", 409);
    const join = async () => {
      if (code && admin) {
        const room = await activeRoom(db, code, status);
        if (room) return json(room.id);
      }
      const id = await create(title, code);
      // The Listener needs no desktop for admission, chat or transcription.
      if (desktops && !code) void desktops.start(id, false);
      if ((code || (live && !desktops)) && status(id).enabled)
        await connect(
          {
            id,
            created: Date.now(),
            code,
            source: "local",
          },
          desktops,
        ).catch(console.error);
      return json(id);
    };
    return code ? lock(code, join) : join();
  }
  const [, id, op] = path.split("/");
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))
    return error("Not found", 404);
  const [m] =
    await db`select (select code from meet_links where meeting=id) as code,id,title,source,created,elapsed,playing,closed,${db.unsafe(clock)} as ms from meetings where id=${id}`;
  if (!m || (onlyMeet && !m.code)) return error("Unknown meeting", 404);
  if (req.method === "GET" && op) {
    if (!desktops || m.closed || path !== "/" + id + "/" + op)
      return error("Not found", 404);
    if (op === "desktop")
      return new Response(Bun.file("web/desktop.html"), {
        headers: {
          "Cache-Control": "no-store",
          "X-Frame-Options": "SAMEORIGIN",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'self'; media-src blob:; style-src 'unsafe-inline'; connect-src " +
            origin.replace("https:", "wss:") +
            "; frame-ancestors 'self'; base-uri 'none'",
        },
      });
    if (
      op === "stream" &&
      req.headers.get("upgrade")?.toLowerCase() === "websocket"
    )
      return desktops.upgrade(id, req, server, session.valid);
    return error("Not found", 404);
  }
  if (req.method === "GET") {
    const segments =
      await db`select * from segments where meeting=${id} order by ms,event`;
    const docs = await db`select * from documents where meeting=${id}`;
    const chat =
      session && m.code
        ? await db`select code,event,speaker,body,ms,bot from meet_chat where meeting=${id} order by ms,event,code`
        : undefined;
    return json(
      {
        ...m,
        code: undefined,
        meetLink: session ? linkFor(m.code) : undefined,
        googleMeet: !!m.code,
        segments,
        chat,
        docs: Object.fromEntries(docs.map((d) => [d.kind, d])),
        connection: status(id),
        desktop: desktops?.state(id),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  if (req.method !== "POST") return error("Method", 405);
  if (m.closed) return error("Session ended", 409);
  if (op === "voice") {
    if (!admin || !desktops || !m.code || path !== "/" + id + "/voice")
      return error("Not found", 404);
    return meetingVoice(id, req, session.valid);
  }
  if (op === "audio") {
    try {
      return await fetch(
        (process.env.TRANSCRIBER || "http://127.0.0.1:4782") + "/" + id,
        {
          method: "POST",
          body: await req.arrayBuffer(),
          signal: AbortSignal.timeout(100000),
        },
      );
    } catch {
      return error("Local speech service unavailable", 503);
    }
  }
  const data = await req.json();
  switch (op) {
    case "change-meeting":
      if (
        !admin ||
        !desktops ||
        m.source !== "local" ||
        path !== "/" + id + "/change-meeting"
      )
        return error("Not found", 404);
      return changeMeeting(m, data);
    case "tool":
      if (!admin || !desktops || !m.code || path !== "/" + id + "/tool")
        return error("Not found", 404);
      if (
        !(await meetingTool(id, data.name, req.headers.get("X-Folio-Listener")))
      )
        return error("Meet could not confirm the requested action", 409);
      return json(true);
    case "presence":
      if (!desktops) return error("Desktop disabled", 404);
      desktops.presence(id);
      return json(true);
    case "start-desktop":
      if (!desktops) return error("Desktop disabled", 404);
      return withCurrentRoom(m, () => {
        void desktops.start(id, !!m.code);
        return json(true);
      });
    case "connect":
    case "retry": {
      if (desktops && (!m.code || !hasGoogle))
        return error("Meet is unavailable", 409);
      if (desktops && data?.previous !== linkFor(m.code)) return linkChanged();
      return withCurrentRoom(m, async () => {
        if (m.code) {
          const room = await activeRoom(db, m.code, status);
          if (room && room.id !== id) return occupied();
          if (invite) {
            const [invitation] =
              await db`select 1 from meet_invites where meeting=${id} and code=${m.code} limit 1`;
            m.invited = !!invitation;
          }
        }
        if (op === "retry" || (m.code && !status(id).active)) {
          if ((await disconnect(id))?.browserCloseFailed) return departureFailed();
        }
        await connect(m, desktops);
        return json(true);
      });
    }
    case "caller": {
      const grant = access(id);
      if (!grant) return error("Desktop unavailable", 409);
      return json(grant, { headers: { "Cache-Control": "no-store" } });
    }
    case "close":
      return withCurrentRoom(m, async () => {
        if (desktops) void desktops.stop(id);
        if (m.code) await disconnect(id, true);
        await db`update meetings set closed=true,playing=null where id=${id}`;
        if (!m.code) await disconnect(id, true);
        return json(true);
      });
    case "line":
      if (!valid(data.text, 2000)) return error("Empty input");
      await db.begin(async (tx) => {
        await tx`select id from meetings where id=${id} for update`;
        const [{ ms }] =
          await tx`select greatest(${m.ms}::int,coalesce(max(ms)+1,0)) ms from segments where meeting=${id}`;
        await append(tx, id, crypto.randomUUID(), "You", data.text, null, ms);
      });
      break;
    case "notes":
    case "canvas": {
      const v = data.content;
      if (
        op === "notes"
          ? typeof v !== "string" || v.length > 50000
          : !Array.isArray(v) ||
            v.length > 250 ||
            !v.every(
              (b) =>
                valid(b.label, 100) &&
                Number.isFinite(b.x) &&
                Number.isFinite(b.y),
            )
      )
        return error("Invalid edit");
      const saved = await saveDocument(id, op, v, data.revision);
      if (!saved)
        return error("Document changed. Reload before editing again.", 409);
      return json(saved);
    }
    default:
      return error("Unknown action");
  }
  return json(true);
}
const appPort = Number(process.env.FOLIO_PORT || 4781);
function serve(tailnet, port = tailnet ? 4786 : appPort) {
  Bun.serve({
    hostname: tailnet ? "127.0.0.1" : process.env.BIND || "127.0.0.1",
    port,
    idleTimeout: 120,
    maxRequestBodySize: 16000000,
    websocket: desktops
      ? desktopSockets
      : admin || tailnet
        ? undefined
        : websocket,
    async fetch(req, server) {
      if (
        !admin &&
        !tailnet &&
        !meetOnly &&
        new URL(req.url).pathname === "/rtc"
      )
        return upgrade(req, server);
      try {
        return await route(req, tailnet, server);
      } catch (e) {
        console.error(e.message);
        return error(
          "Could not complete this request. Check the local services.",
          500,
        );
      }
    },
  });
}
serve();
const mainPort = Number(process.env.FOLIO_MAIN_PORT);
if (Number.isInteger(mainPort) && mainPort > 0 && mainPort !== appPort)
  serve(null, mainPort);
const tailnetConfig = Bun.file(process.cwd() + "/.local/tailnet.json");
if (await tailnetConfig.exists()) {
  const entries = [await tailnetConfig.json()].flat();
  if (!entries.length || entries.some((entry) => !entry?.host || !entry.login))
    throw Error("Invalid Tailscale settings");
  serve(entries);
}
