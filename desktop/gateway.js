// The meeting Deployment accepts only text from Folio's server. A desktop pod
// additionally requires its own private bearer key for every request.
import { timingSafeEqual } from "node:crypto";
import { readdir, writeFile } from "node:fs/promises";
import { audioLimit, jsonLimit, readBody, speech } from "./speech.js";
import { debugAudio } from "./debug-audio.js";

const meeting = process.argv[2] === "--meeting";
const key = meeting ? undefined : process.env.FOLIO_DESKTOP_KEY;
if (!meeting && !key) throw Error("Missing desktop key");
const expected = key && Buffer.from("Bearer " + key);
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

async function stop(proc) {
  if (proc.exitCode !== null) return;
  const timer = setTimeout(() => proc.kill(), 1500);
  try {
    // The encoder can exit between a WebSocket write and its close event.
    // A broken pipe belongs to that stream, never to the whole gateway.
    await proc.stdin.end();
  } catch {
    // A terminated encoder has already closed the read end.
  } finally {
    await proc.exited;
    clearTimeout(timer);
  }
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
      await stop(probe);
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
let switchVersion = 0;
let authority = new AbortController();
let busy = false;
let handoffRevision;
const started = new Set();
let taskController;
function revoke() {
  revision++;
  authority.abort();
  authority = new AbortController();
  taskController?.abort();
}
function switchStatus() {
  return "freefall " + (enabled ? (configured ? "on" : "unconfigured") : "off");
}

// Only a fixed shortcut reaches TailRemote. Clipboard contents, including
// line breaks, are never parsed as input commands or process arguments.
async function paste(ws, payload) {
  let text;
  try {
    text = JSON.parse(payload);
  } catch {
    return ws.sendText("paste error");
  }
  if (typeof text !== "string" || !text || text.includes("\0"))
    return ws.sendText("paste error");
  if (enabled) revoke();
  if (busy) return ws.sendText("paste busy");
  busy = true;
  try {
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
      switchVersion++;
      visionProbe = undefined;
      revoke();
      ws.publish("freefall", switchStatus());
    }
    return ws.sendText(switchStatus());
  }
  if (!enabled) return ws.sendText(switchStatus());
  const task = request.slice(4);
  if (!request.startsWith("run ") || !validTask(task))
    return ws.sendText("freefall unsupported");
  if (busy) return ws.sendText("freefall busy");
  const version = switchVersion;
  const result = await runTask(task, ws.data.viewer.signal).catch(() => ({
    status: "error",
  }));
  // Manual input should report cancellation. A switch cycle supersedes it.
  if (version === switchVersion && ws.readyState === 1)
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

// Pass text on stdin and validate each child response before returning it.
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
async function classify(data, signal) {
  const { source, text, context = { sharing: false, starting: false } } = data;
  if (
    !["chat", "speech", "admin_voice"].includes(source) ||
    typeof text !== "string" ||
    !text.trim() ||
    text.includes("\0") ||
    (meeting && !data.context) ||
    typeof context?.sharing !== "boolean" ||
    typeof context.starting !== "boolean" ||
    (context.pending !== undefined && typeof context.pending !== "boolean") ||
    Object.keys(context).length !== (context.pending === undefined ? 2 : 3) ||
    Object.keys(data).length !== (meeting || !data.context ? 3 : 4)
  )
    return new Response(null, { status: 400 });
  if (queued >= 32) return Response.json({ status: "busy" });
  queued++;
  const decision = intake.then(() =>
    invoke(
      "intake.py",
      { source, text, context },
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
  const size = Object.keys(result).length;
  if (!size) return Response.json({});
  if (size === 1 && ["error", "unconfigured", "busy"].includes(result.status))
    return Response.json({ status: result.status });
  if (!configured) return Response.json({ status: "unconfigured" });
  if (
    size === 1 &&
    (["leave", "start_desktop", "stop_sharing", "share_screen"].includes(
      result.tool,
    ) ||
      (result.tool === "cancel_pending" && context.pending === true))
  )
    return Response.json({ tool: result.tool });
  // Intake strips only the wake address and whitespace. Never forward a
  // rewritten goal or additional fields from a provider.
  if (
    size === 2 &&
    (["desktop_task", "share_and_task"].includes(result.tool) ||
      (result.tool === "replace_pending" && context.pending === true)) &&
    validTask(result.task) &&
    result.task === result.task.trim() &&
    text.trimEnd().endsWith(result.task)
  )
    return Response.json({ tool: result.tool, task: result.task });
  return Response.json({ status: "error" });
}

function agent(input, signal, timeout) {
  return invoke(
    "agent.py",
    input,
    { ...process.env, FREEFALL_PROVIDER: provider, [keys[vendor]]: modelKey },
    signal,
    timeout,
  );
}

// A single synthetic image verifies vision support across handoffs. Keep the
// probe isolated from desktop sockets, user content and individual requests.
let visionProbe;
let retryAt = 0;
let checkedAt = 0;
function visionReady() {
  // Recheck on later transfers. A burst of manual keyboard input can
  // change the revision repeatedly, so share recent successful probes.
  if (checkedAt && Date.now() - checkedAt >= 120000) {
    checkedAt = 0;
    visionProbe = undefined;
  }
  if (!visionProbe && Date.now() >= retryAt) {
    const probe = invoke(
      "agent.py",
      { check: "vision" },
      { FREEFALL_PROVIDER: provider, [keys[vendor]]: modelKey },
      AbortSignal.timeout(8000),
      7500,
    )
      .then(
        (result) => result.ready === true && Object.keys(result).length === 1,
      )
      .catch(() => false)
      .then((ready) => {
        if (visionProbe !== probe) return false;
        if (ready) checkedAt = Date.now();
        else {
          visionProbe = undefined;
          retryAt = Date.now() + 120000;
        }
        return ready;
      });
    visionProbe = probe;
  }
  return visionProbe ?? false;
}

async function handoff(data, signal) {
  if (Object.keys(data).length !== 1)
    return new Response(null, { status: 400 });
  if (!enabled) return Response.json({ status: "off" });
  if (!configured) return Response.json({ status: "unconfigured" });
  if (display !== "ready" || Date.now() < retryAt)
    return Response.json({ status: "error" });
  // Recheck a reconnect even if the switch did not change during the outage.
  handoffRevision = undefined;
  const result = await agent({ check: true }, signal, 11000);
  if (
    result.ready !== true ||
    Object.keys(result).length !== 1 ||
    !(await visionReady())
  )
    return Response.json({ status: "error" });
  if (!signal.aborted && data.revision === revision) handoffRevision = revision;
  return Response.json({ ready: true });
}

function activeRevision() {
  if (enabled && display === "ready" && handoffRevision === revision)
    return revision;
}

async function execute(data, signal) {
  const { id, task, sharing, issued } = data;
  if (
    Object.keys(data).length !== 5 ||
    !Number.isFinite(issued) ||
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ||
    !validTask(task) ||
    typeof sharing !== "boolean"
  )
    return new Response(null, { status: 400 });
  if (activeRevision() !== data.revision || started.has(id.toLowerCase()))
    return new Response(null, { status: 409 });
  if (busy) return Response.json({ status: "busy", actions: 0 });
  // Keep IDs only. Never replay an accepted action, even after a lost reply.
  started.add(id.toLowerCase());
  return Response.json(await runTask(task, signal, sharing));
}

async function deliver(req, path) {
  const body = await readBody(req, jsonLimit);
  if (body instanceof Response) return body;
  if (path === "/display") {
    void activate();
    return Response.json({ display });
  }
  if (
    req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  )
    return new Response(null, { status: 415 });
  let data;
  try {
    data = JSON.parse(body.toString("utf8"));
  } catch {
    return new Response(null, { status: 400 });
  }
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    (!meeting && (!Number.isSafeInteger(data.revision) || data.revision < 0))
  )
    return new Response(null, { status: 400 });
  const signal = meeting
    ? req.signal
    : AbortSignal.any([req.signal, authority.signal]);
  const stale = () =>
    signal.aborted ||
    (!meeting &&
      (data.revision !== revision || (!enabled && path !== "/handoff")));
  if (stale()) return new Response(null, { status: 409 });
  let response;
  try {
    if (path === "/events") response = await classify(data, signal);
    else if (path === "/handoff") response = await handoff(data, signal);
    else response = await execute(data, signal);
  } catch {
    response = Response.json(
      path === "/tasks" ? { status: "error", actions: 0 } : { status: "error" },
    );
  }
  return stale() ? new Response(null, { status: 409 }) : response;
}

async function runTask(task, source, sharing) {
  if (!configured) return { status: "unconfigured", actions: 0 };
  busy = true;
  taskController = new AbortController();
  const signal = AbortSignal.any([source, taskController.signal]);
  try {
    signal.throwIfAborted();
    if (display !== "ready") throw Error("Display unavailable");
    const result = await agent(
      sharing === undefined ? task : { task, sharing },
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

if (!external && !meeting) {
  await activate();
  if (display !== "ready") throw Error("Desktop unavailable");
}

// A Meet presentation has its own capture slot, independent of admin viewers.
const streams = { "/stream": 0, "/presentation": 0 };

const audio = meeting
  ? null
  : debugAudio(process.env.XDG_RUNTIME_DIR, (packet) =>
      server.publish("debug-audio", packet),
    );
const server = Bun.serve({
  port: 8080,
  hostname: "0.0.0.0",
  maxRequestBodySize: meeting ? jsonLimit : audioLimit,
  fetch(req, server) {
    const path = new URL(req.url).pathname;
    if (meeting) {
      if (path === "/healthz" && req.method === "GET")
        return Response.json({ ok: true });
      if (path !== "/events") return new Response(null, { status: 404 });
    } else if (!authorized(req)) return new Response(null, { status: 403 });
    if (path === "/freefall") {
      if (req.method !== "GET") return new Response(null, { status: 405 });
      return Response.json(
        { enabled, revision, configured, display },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (
      ["/display", "/events", "/handoff", "/tasks", "/speech"].includes(path)
    ) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      if (path === "/speech") {
        server.timeout(req, 15);
        return speech(req, activeRevision, authority.signal, {
          meet: audio.meet,
        });
      }
      server.timeout(req, path === "/handoff" ? 20 : 190);
      return deliver(req, path);
    }
    if (!Object.hasOwn(streams, path))
      return new Response(null, { status: 403 });
    if (display !== "ready") return new Response(null, { status: 409 });
    if (streams[path] >= (path === "/stream" ? 2 : 1))
      return new Response(null, { status: 429 });
    if (!server.upgrade(req, { data: { path } }))
      return new Response(null, { status: 400 });
    streams[path]++;
  },
  websocket: meeting
    ? undefined
    : {
        idleTimeout: 120,
        maxPayloadLength: 16384,
        backpressureLimit: 4194304,
        closeOnBackpressureLimit: true,
        async open(ws) {
          if (ws.data.path === "/stream") {
            ws.data.viewer = new AbortController();
            ws.subscribe("freefall");
            ws.subscribe("debug-audio");
          }
          try {
            const proc = (ws.data.proc = start());
            for await (const packet of frames(proc)) {
              if (ws.sendBinary(packet) === 0) break;
            }
          } catch (error) {
            if (ws.readyState === 1) console.error(error.message);
          } finally {
            ws.close(1011);
          }
        },
        async message(ws, line) {
          if (!ws.data.viewer) return ws.close(1008);
          if (typeof line !== "string") {
            if (!audio.microphone(line)) ws.close(1008);
            return;
          }
          if (/[\r\n\0]/.test(line)) return ws.close(1008);
          if (line.startsWith("paste ")) return paste(ws, line.slice(6));
          if (
            !line.startsWith("freefall run ") &&
            Buffer.byteLength(line) > 384
          )
            return ws.close(1008);
          if (line.startsWith("freefall ")) return freefall(ws, line.slice(9));
          // Passive cursor motion and release events do not revoke a handoff.
          if (
            enabled &&
            line !== "wheel 0 0" &&
            /^(button [0-4] 1|key 1 (?:[0-9]|1[0-5]) [a-zA-Z0-9]{1,39}|wheel -?\d{1,4} -?\d{1,4}|text .+)$/.test(
              line,
            )
          )
            revoke();
          try {
            const input = ws.data.proc.stdin;
            input.write(line + "\n");
            await input.flush();
          } catch {
            ws.close(1011);
          }
        },
        close(ws) {
          streams[ws.data.path]--;
          ws.data.viewer?.abort();
          if (ws.data.proc) stop(ws.data.proc);
        },
      },
});
