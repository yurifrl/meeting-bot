// The private pod endpoint accepts only Folio's per-pod bearer key.
// The browser never receives the key or an address inside the cluster.
import { timingSafeEqual } from "node:crypto";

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
  fetch(req, server) {
    if (new URL(req.url).pathname !== "/stream" || !authorized(req))
      return new Response(null, { status: 403 });
    if (server.pendingWebSockets >= 2)
      return new Response(null, { status: 429 });
    if (!server.upgrade(req, { data: {} }))
      return new Response(null, { status: 400 });
  },
  websocket: {
    idleTimeout: 120,
    maxPayloadLength: 384,
    backpressureLimit: 4194304,
    closeOnBackpressureLimit: true,
    async open(ws) {
      const proc = (ws.data.proc = start());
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
      const input = ws.data.proc.stdin;
      input.write(line + "\n");
      input.flush();
    },
    close(ws) {
      stop(ws.data.proc);
    },
  },
});
