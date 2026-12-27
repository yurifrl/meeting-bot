// The private pod endpoint accepts only Folio's per-pod bearer key.
// The browser never receives the key or an address inside the cluster.
import { timingSafeEqual } from "node:crypto";
import { readdir, writeFile } from "node:fs/promises";

const key = process.env.FOLIO_DESKTOP_KEY;
if (!key) throw Error("Missing desktop key");
const expected = Buffer.from("Bearer " + key);
delete process.env.FOLIO_DESKTOP_KEY;

const python = "/usr/local/lib/freefall/python/bin/python3";
const provider = process.env.FREEFALL_PROVIDER?.trim() || "";
delete process.env.FREEFALL_PROVIDER;
const vendor = provider.split(":")[0];
const keys = {
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  gemini: "GEMINI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
};
const modelKey = process.env.FREEFALL_API_KEY?.trim();
delete process.env.FREEFALL_API_KEY;
const configured =
  !!modelKey &&
  Object.hasOwn(keys, vendor) &&
  !!provider.slice(vendor.length + 1).trim();

function authorized(req) {
  const value = Buffer.from(req.headers.get("authorization") || "");
  return value.length === expected.length && timingSafeEqual(value, expected);
}

function start() {
  return Bun.spawn(["tailremote", "--folio-stream"], {
    env: { ...process.env },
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

// The two containers share only this private runtime directory. Sway creates
// both sockets after boot.sh sees the activation file.
const external = process.argv[2] === "--external";
let display = "stopped";
let activation;
async function startDisplay() {
  if (external) {
    const runtime = process.env.XDG_RUNTIME_DIR;
    // A previous attempt may have timed out while Sway was still starting.
    await writeFile(runtime + "/activate", "", { mode: 0o600, flag: "a" });
    const deadline = Date.now() + 30000;
    for (;;) {
      const sockets = await readdir(runtime);
      const ipc = sockets.find((name) =>
        /^sway-ipc\.\d+\.\d+\.sock$/.test(name),
      );
      const wayland = sockets.find((name) => /^wayland-\d+$/.test(name));
      if (ipc && wayland) {
        process.env.SWAYSOCK = runtime + "/" + ipc;
        process.env.WAYLAND_DISPLAY = wayland;
        break;
      }
      if (Date.now() >= deadline) throw Error("Display startup timed out");
      await Bun.sleep(200);
    }
  }
  // Pod readiness only means the gateway is listening. A viewer needs a real
  // keyframe from this compositor before it can open the stream.
  // Sway can publish the sockets before its output accepts capture clients.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const probe = start();
    const timeout = setTimeout(
      () => probe.kill(),
      Math.min(5000, deadline - Date.now()),
    );
    try {
      for await (const packet of frames(probe)) {
        if (packet[0] === 1) {
          console.log("TailRemote capture ready");
          return;
        }
      }
    } catch {
      console.warn("Waiting for TailRemote's first frame");
    } finally {
      clearTimeout(timeout);
      stop(probe);
      await probe.exited;
    }
    await Bun.sleep(350);
  }
  throw Error("Capture timeout");
}

function activate() {
  if (!activation) {
    display = "starting";
    activation = startDisplay().then(
      () => {
        display = "ready";
      },
      (error) => {
        console.error("Display startup failed", error.code || error.message);
        display = "error";
        activation = undefined;
      },
    );
  }
  return activation;
}

// A single desktop owns the switch, including across viewer reconnects.
let enabled = process.env.FOLIO_FREEFALL_OFF !== "1";
let revision = 0;
let epoch = new AbortController();
let busy = false;
let manualInput = 0;
let taskController;
function switchStatus() {
  return "freefall " + (enabled ? (configured ? "on" : "unconfigured") : "off");
}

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
      env: { ...process.env },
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
  if (request === "status") return ws.sendText(switchStatus());
  if (request === "on" || request === "off") {
    if (enabled !== (request === "on")) {
      enabled = request === "on";
      revision++;
      epoch.abort();
      epoch = new AbortController();
      taskController?.abort();
      ws.publish("freefall", switchStatus());
    }
    return ws.sendText(switchStatus());
  }
  if (!enabled) return ws.sendText(switchStatus());
  const task = request.slice(4);
  if (!request.startsWith("run ") || !validTask(task))
    return ws.sendText("freefall unsupported");
  if (busy) return ws.sendText("freefall busy");
  const version = revision;
  const result = await runTask(task, ws.data.viewer.signal).catch(() => ({
    status: "error",
  }));
  if (version === revision && ws.readyState === 1)
    ws.sendText("freefall " + result.status);
}

function validTask(task) {
  return (
    typeof task === "string" &&
    task.trim() &&
    task.length <= 1000 &&
    !task.includes("\0")
  );
}

// Pass text on stdin. Neither child can return arbitrary text to the Listener.
async function invoke(script, input, env, signal, timeout) {
  signal.throwIfAborted();
  const child = Bun.spawn([python, "-EB", "/opt/folio/" + script], {
    env,
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "ignore",
    timeout,
    signal,
  });
  const [code, output] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);
  signal.throwIfAborted();
  if (code !== 0) throw Error("Freefall failed");
  const result = JSON.parse(output);
  if (!result || typeof result !== "object" || Array.isArray(result))
    throw Error("Invalid Freefall response");
  return result;
}

// Classify fresh events independently of any in-flight desktop task. A leave
// or stop request must be able to reach the Listener while the task runs.
let intake = Promise.resolve();
let queued = 0;
async function deliver(req) {
  if (
    req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  )
    return new Response(null, { status: 415 });
  const data = await req.json().catch(() => null);
  if (
    !Number.isSafeInteger(data?.revision) ||
    !["chat", "speech"].includes(data.source) ||
    typeof data.text !== "string" ||
    !data.text.trim() ||
    data.text.includes("\0") ||
    Object.keys(data).length !== 3
  )
    return new Response(null, { status: 400 });
  const stale = () =>
    !enabled || req.signal.aborted || data.revision !== revision;
  if (stale()) return new Response(null, { status: 409 });
  const signal = AbortSignal.any([req.signal, epoch.signal]);
  const occupied = busy;
  const inputAtStart = manualInput;
  try {
    if (queued >= 32) return Response.json({ status: "busy", actions: 0 });
    queued++;
    const decision = intake.then(() =>
      invoke(
        "intake.py",
        { source: data.source, text: data.text },
        configured
          ? { FREEFALL_PROVIDER: provider, FREEFALL_API_KEY: modelKey }
          : {},
        signal,
        15000,
      ),
    );
    intake = decision.then(
      () => queued--,
      () => queued--,
    );
    const result = await decision;
    if (stale()) return new Response(null, { status: 409 });
    const size = Object.keys(result).length;
    if (!size) return Response.json({});
    if (size !== 1) throw Error("Invalid decision");
    if (["off", "error", "unconfigured"].includes(result.status))
      return Response.json({ status: result.status });
    if (!configured) return Response.json({ status: "unconfigured" });
    if (
      ["leave", "start_desktop", "stop_sharing", "share_screen"].includes(
        result.tool,
      )
    )
      return Response.json({ tool: result.tool });
    if (!validTask(result.task)) throw Error("Invalid task");
    if (occupied || busy) return Response.json({ status: "busy", actions: 0 });
    // A delayed decision must not take control back after a manual edit.
    if (inputAtStart !== manualInput)
      return Response.json({ status: "stopped", actions: 0 });
    const outcome = await runTask(result.task, signal);
    if (stale()) return new Response(null, { status: 409 });
    return Response.json(outcome);
  } catch {
    if (stale()) return new Response(null, { status: 409 });
    return Response.json({ status: "error" });
  }
}

async function runTask(task, source) {
  if (!configured) return { status: "unconfigured", actions: 0 };
  busy = true;
  taskController = new AbortController();
  const signal = AbortSignal.any([source, taskController.signal]);
  try {
    signal.throwIfAborted();
    await activate();
    if (display !== "ready") throw Error("Display unavailable");
    const result = await invoke(
      "agent.py",
      task,
      { ...process.env, FREEFALL_PROVIDER: provider, [keys[vendor]]: modelKey },
      signal,
      120000,
    );
    if (
      ![
        "done",
        "error",
        "timeout",
        "stopped",
        "blocked",
        "unconfigured",
      ].includes(result.status) ||
      !Number.isSafeInteger(result.actions) ||
      result.actions < 0 ||
      (result.status === "done" && result.actions === 0)
    )
      throw Error("Desktop task failed");
    return { status: result.status, actions: result.actions };
  } catch {
    if (signal.aborted) return { status: "stopped", actions: 0 };
    throw Error("Desktop task failed");
  } finally {
    taskController = null;
    busy = false;
  }
}

if (!external) {
  await activate();
  if (display !== "ready") throw Error("Desktop unavailable");
}

Bun.serve({
  port: 8080,
  hostname: "0.0.0.0",
  maxRequestBodySize: 16384,
  fetch(req, server) {
    if (!authorized(req)) return new Response(null, { status: 403 });
    const path = new URL(req.url).pathname;
    if (path === "/freefall") {
      if (req.method !== "GET") return new Response(null, { status: 405 });
      return Response.json(
        { enabled, revision, configured, display },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (path === "/display" || path === "/events") {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      if (path === "/display") {
        void activate();
        return Response.json({ display });
      }
      server.timeout(req, 190);
      return deliver(req);
    }
    if (path !== "/stream") return new Response(null, { status: 403 });
    if (display !== "ready") return new Response(null, { status: 409 });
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
      ws.data.viewer = new AbortController();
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
      // Direct input from an admin takes control away from the agent.
      if (/^(button |key 1 |wheel |text |paste )/.test(line)) {
        manualInput++;
        taskController?.abort();
      }
      if (line.startsWith("paste ")) return paste(ws, line.slice(6));
      if (!line.startsWith("freefall run ") && Buffer.byteLength(line) > 384)
        return ws.close(1008);
      if (line.startsWith("freefall ")) return freefall(ws, line.slice(9));
      const input = ws.data.proc.stdin;
      input.write(line + "\n");
      input.flush();
    },
    close(ws) {
      ws.data.viewer.abort();
      stop(ws.data.proc);
    },
  },
});
