// The private pod endpoint accepts only Folio's per-pod bearer key.
// The browser never receives the key or an address inside the cluster.
import { timingSafeEqual } from "node:crypto";
import { open, unlink } from "node:fs/promises";

const key = process.env.FOLIO_DESKTOP_KEY;
if (!key) throw Error("Missing desktop key");
const expected = Buffer.from("Bearer " + key);
delete process.env.FOLIO_DESKTOP_KEY;

function authorized(req) {
  const value = Buffer.from(req.headers.get("authorization") || "");
  return value.length === expected.length && timingSafeEqual(value, expected);
}

function start() {
  return Bun.spawn(["tailremote", "--folio-stream"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
}

// A four-byte big-endian length precedes each keyframe flag and Annex B unit.
// Pipe reads may split either the prefix or the payload at any byte.
async function* frames(proc) {
  let buffer = Buffer.alloc(0);
  for await (const chunk of proc.stdout) {
    buffer = buffer.length
      ? Buffer.concat([buffer, chunk])
      : Buffer.from(chunk);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32BE();
      if (length < 2 || length > 4194304) throw Error("Invalid frame size");
      if (buffer.length < 4 + length) break;
      yield buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
    }
  }
  throw Error("TailRemote stopped");
}

function stop(proc) {
  if (proc.exitCode !== null) return;
  proc.stdin.end();
  const timer = setTimeout(() => proc.kill(), 1500);
  proc.exited.then(() => clearTimeout(timer));
}

// A single desktop owns the switch, including across viewer reconnects.
// Pass the private command through stdin, never a shell or process arguments.
async function translate(phrase) {
  const child = Bun.spawn(["python3", "-EsB", "/opt/folio/actions.py"], {
    stdin: Buffer.from(phrase),
    stdout: "pipe",
    stderr: "ignore",
    timeout: 3000,
  });
  const input = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw Error("Freefall failed");
  return input;
}

let agent = "unavailable";
try {
  if ((await translate("scroll down")) === "wheel 0 360\n")
    agent = process.env.FOLIO_FREEFALL_OFF === "1" ? "off" : "on";
} catch {
  console.error("Freefall unavailable");
}
let revision = 0;
let busy = false;
// Only a fixed shortcut reaches TailRemote. Clipboard contents, including
// line breaks, are never parsed as input commands or process arguments.
async function paste(ws, payload) {
  if (busy) return ws.sendText("paste busy");
  busy = true;
  try {
    const text = JSON.parse(payload);
    if (typeof text !== "string" || !text || text.includes("\0"))
      return ws.sendText("paste error");
    const copy = Bun.spawn(["wl-copy", "--type", "text/plain;charset=utf-8"], {
      stdin: Buffer.from(text),
      stdout: "ignore",
      stderr: "ignore",
      timeout: 3000,
    });
    if ((await copy.exited) !== 0) throw Error("Clipboard unavailable");
    if (ws.readyState !== 1) return;
    const input = ws.data.proc.stdin;
    input.write("release\nkey 1 2 KeyV\nkey 0 2 KeyV\nrelease\n");
    await input.flush();
    ws.sendText("paste sent");
  } catch {
    if (ws.readyState === 1) ws.sendText("paste error");
  } finally {
    busy = false;
  }
}

async function freefall(ws, request) {
  if (agent === "unavailable" || request === "status")
    return ws.sendText("freefall " + agent);
  if (request === "on" || request === "off") {
    if (agent !== request) {
      agent = request;
      revision++;
      ws.publish("freefall", "freefall " + agent);
    }
    return ws.sendText("freefall " + agent);
  }
  if (agent !== "on") return ws.sendText("freefall off");
  if (!request.startsWith("run ")) return ws.sendText("freefall unsupported");
  if (busy) return ws.sendText("freefall busy");
  const version = revision;
  busy = true;
  try {
    const lines = await translate(request.slice(4));
    if (version !== revision || ws.readyState !== 1) return;
    if (!lines) return ws.sendText("freefall unsupported");
    const { proc } = ws.data;
    if (proc.exitCode !== null) return ws.close(1011);
    proc.stdin.write(lines);
    await proc.stdin.flush();
    ws.sendText("freefall sent");
  } catch {
    ws.sendText("freefall error");
  } finally {
    busy = false;
  }
}

// Mousepad may delegate to an existing process or keep running itself.
// Verify the newly opened document from Sway in either case.
async function showDocument(path, name) {
  const editor = Bun.spawn(["mousepad", path], {
    stdout: "ignore",
    stderr: "ignore",
  });
  editor.unref();
  for (const delay of [80, 150, 300, 500, 800, 1200]) {
    await Bun.sleep(delay);
    if (editor.exitCode !== null && editor.exitCode !== 0) break;
    const tree = Bun.spawn(["swaymsg", "-r", "-t", "get_tree"], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: 1000,
    });
    const windows = await new Response(tree.stdout).text();
    if ((await tree.exited) !== 0) break;
    if (windows.includes(name)) return;
  }
  throw Error("Mousepad did not open the document");
}

// The Listener can deliver plain text even when both stream slots are busy.
// Never type meeting-generated content into the focused application.
async function deliver(req) {
  if (req.method === "GET")
    return Response.json(
      { enabled: agent === "on", revision },
      {
        headers: { "Cache-Control": "no-store" },
      },
    );
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const data = await req.json().catch(() => null);
  const text = data?.text;
  if (
    !Number.isSafeInteger(data?.revision) ||
    typeof text !== "string" ||
    !text.trim() ||
    text.includes("\0")
  )
    return new Response(null, { status: 400 });
  if (agent !== "on" || busy || data.revision !== revision)
    return new Response(null, { status: 409 });
  busy = true;
  const name = "Folio-" + crypto.randomUUID() + ".txt";
  const path = process.env.HOME + "/" + name;
  let file;
  let opened = false;
  try {
    file = await open(path, "wx", 0o600);
    try {
      await file.writeFile(text);
    } finally {
      await file.close();
    }
    if (data.revision !== revision || req.signal.aborted)
      return new Response(null, { status: 409 });
    await showDocument(path, name);
    opened = true;
    return Response.json(true);
  } catch {
    return new Response(null, { status: 503 });
  } finally {
    if (file && !opened) await unlink(path).catch(() => {});
    busy = false;
  }
}

// Do not pass Kubernetes readiness until the actual compositor and encoder
// have produced a keyframe, even on a machine without a GPU.
const probe = start();
const timeout = setTimeout(() => probe.kill(), 15000);
try {
  for await (const packet of frames(probe)) {
    if (packet[0] === 1) break;
  }
} finally {
  clearTimeout(timeout);
  stop(probe);
}
await probe.exited;
console.log("TailRemote capture ready");

Bun.serve({
  port: 8080,
  hostname: "0.0.0.0",
  maxRequestBodySize: 16384,
  fetch(req, server) {
    if (!authorized(req)) return new Response(null, { status: 403 });
    const path = new URL(req.url).pathname;
    if (path === "/freefall") return deliver(req);
    if (path !== "/stream") return new Response(null, { status: 403 });
    if (server.pendingWebSockets >= 2)
      return new Response(null, { status: 429 });
    if (!server.upgrade(req, { data: {} }))
      return new Response(null, { status: 400 });
  },
  websocket: {
    idleTimeout: 120,
    maxPayloadLength: 16384,
    backpressureLimit: 4194304,
    closeOnBackpressureLimit: true,
    async open(ws) {
      const proc = (ws.data.proc = start());
      ws.subscribe("freefall");
      try {
        for await (const packet of frames(proc)) {
          if (ws.sendBinary(packet) === 0) break;
        }
      } catch (error) {
        if (ws.readyState === 1) console.error(error.message);
      } finally {
        ws.close(1011);
      }
    },
    message(ws, line) {
      if (typeof line !== "string" || /[\r\n\0]/.test(line))
        return ws.close(1008);
      if (line.startsWith("paste ")) return paste(ws, line.slice(6));
      if (Buffer.byteLength(line) > 384) return ws.close(1008);
      if (line.startsWith("freefall ")) return freefall(ws, line.slice(9));
      const input = ws.data.proc.stdin;
      input.write(line + "\n");
      input.flush();
    },
    close(ws) {
      stop(ws.data.proc);
    },
  },
});
