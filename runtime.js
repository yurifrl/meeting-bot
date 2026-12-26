import { monitor } from "./meet/session.js";
import { transcription } from "./stream.js";
import { speechFrame } from "./media.js";
// Local Apple Containers driver. Never pass user-provided commands, names or ports.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { answer } from "./chat.js";
import { bindBoard } from "./board.js";
import { db } from "./db.js";
export const meetOnly = process.env.FOLIO_MEET_ONLY === "1";
const enabled = meetOnly || process.env.FOLIO_LOCAL === "1";
const sessions = new Map();
const tickets = new Map();
const secret = crypto.randomUUID();
let relay;
const browserEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !key.startsWith("GOOGLE_ACCOUNT_") &&
      !["STUDIO_DB", "FOLIO_ADMIN_PASSWORD"].includes(key),
  ),
);
async function run(args, timeout = 30000, input) {
  const p = Bun.spawn(args, {
    env: args[0] === "agent-browser" ? browserEnv : process.env,
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    timeout,
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code !== 0 && input !== undefined)
    throw Error("Browser evaluation failed");
  if (code !== 0)
    throw Error(args[0] + " " + args[1] + " failed: " + err.slice(-240));
  return out.trim();
}
function requireLive(s) {
  if (s.stopped) throw Error("Meeting ended");
}
function issue(s, role) {
  const key = crypto.randomUUID();
  tickets.set(key, { s, role });
  setTimeout(() => tickets.delete(key), 60000).unref();
  return key;
}
function browserName(s, role) {
  return "folio-" + role + "-" + s.id.slice(0, 12);
}
function browser(s, role, ...args) {
  const chrome =
    process.env.CHROME_EXECUTABLE ||
    (process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : "/usr/bin/chromium");
  return run([
    "agent-browser",
    "--session",
    browserName(s, role),
    "--executable-path",
    chrome,
    "--args",
    [
      ...(role === "meet"
        ? ["--deny-permission-prompts", "--mute-audio", "--lang=en-US"]
        : []),
      ...(process.platform === "linux"
        ? ["--no-sandbox", "--disable-dev-shm-usage"]
        : []),
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
    ].join(","),
    ...args,
  ]);
}
async function join(s, role) {
  const key = issue(s, role);
  await browser(s, role, "open", "http://127.0.0.1:4781/call#" + key);
  if (s.stopped) return closeBrowser(s, role);
}
function forward(s, role, chunk, speaker) {
  const { audio, receiver } = s.peers.get(role)?.data || {};
  if (role === "scribe" && receiver?.readyState === 1)
    receiver.send(speechFrame(chunk, speaker, Date.now() - s.start));
  if (role === "desktop" && audio?.stdin.writable)
    audio.stdin.write(Buffer.from(chunk, "base64"));
}
function closeBrowser(s, role) {
  return run([
    "agent-browser",
    "--session",
    browserName(s, role),
    "close",
  ]).catch(() => {});
}
function send(s, role, msg) {
  s.peers.get(role)?.send(JSON.stringify(msg));
}
async function startDesktop(s) {
  const { name, port } = s;
  const inspect = await run(["container", "inspect", name]).catch(() => null);
  if (!inspect) {
    if (name === "folio-board") throw Error("Previous desktop unavailable");
    await run(
      [
        "container",
        "run",
        "-d",
        "--name",
        name,
        "--memory",
        "2G",
        "--cpus",
        "2",
        "-p",
        "127.0.0.1:" + port + ":6080",
        "folio-desktop:workspace",
      ],
      90000,
    );
  } else if (JSON.parse(inspect)[0].status.state !== "running")
    await run(["container", "start", name]);
  requireLive(s);
  for (let i = 0; i < 40; i++) {
    try {
      if (
        (
          await fetch("http://127.0.0.1:" + port + "/vnc.html", {
            signal: AbortSignal.timeout(800),
          })
        ).ok
      )
        break;
    } catch {}
    await Bun.sleep(400);
  }
  requireLive(s);
  s.password = await run([
    "container",
    "exec",
    name,
    "cat",
    "/tmp/folio-runtime/pass",
  ]);
  if (!/^[0-9a-f]{8}$/.test(s.password))
    throw Error("Desktop login unavailable");
  const version = await run([
    "container",
    "exec",
    name,
    "cat",
    "/opt/folio/version",
  ]).catch(() => "legacy");
  if (version === "board-v2") {
    s.unbind = bindBoard(s);
    await Bun.sleep(900);
  }
  requireLive(s);
  const bridge = spawn("python3", ["lab/frames.py"], {
    env: { ...process.env, FOLIO_CONTAINER: name },
    stdio: ["pipe", "pipe", "inherit"],
  });
  s.bridge = bridge;
  bridge.stdin.on("error", () => {});
  bridge.on("exit", () => {
    s.frame = null;
    s.errors.desktop = "DeskDive capture stopped";
  });
  createInterface({ input: bridge.stdout }).on("line", (line) => {
    const data = JSON.parse(line);
    if (data.frame) s.frame = data.frame;
    send(s, "desktop", data);
  });
  await join(s, "desktop");
}
export async function connect(m) {
  if (!enabled || (meetOnly && !m.code)) throw Error("Call type unavailable");
  if (m.closed || m.source !== "local") throw Error("Meeting unavailable");
  if (sessions.has(m.id)) return;
  if (m.code) {
    const s = {
      id: m.id,
      start: new Date(m.created).getTime(),
      errors: {},
      state: null,
    };
    sessions.set(m.id, s);
    const speech = transcription(m.id, () => {
      s.errors.speech =
        "Speech processing failed. Check Whisper and reconnect.";
    });
    const agent = ["agent-browser", "--session", browserName(s, "meet")];
    const command = (...args) =>
      args.includes("--init-script")
        ? browser(s, "meet", ...args)
        : run([...agent, ...args]);
    async function evaluate(script) {
      const out = await run(
        [...agent, "--json", "eval", "--stdin"],
        30000,
        script,
      );
      return JSON.parse(out).data.result;
    }
    s.meet = monitor(s, m.code, command, speech, evaluate);
    return;
  }
  if (!existsSync(".local/relay"))
    throw Error("Build the local media relay first");
  if (!relay) {
    relay = spawn(".local/relay", [], {
      env: { FOLIO_RELAY: secret },
      stdio: "inherit",
    });
    relay.on("exit", () => {
      relay = null;
    });
  }
  const s = {
    id: m.id,
    peers: new Map(),
    errors: {},
    start: new Date(m.created).getTime(),
  };
  sessions.set(m.id, s);
  try {
    const [slot] =
      await db`insert into desktops(meeting) values(${m.id}) on conflict(meeting) do update set meeting=excluded.meeting returning port`;
    s.port = slot.port;
    s.name = s.port === 6082 ? "folio-board" : "folio-" + s.id;
    requireLive(s);
    for (const [role, start] of [
      ["scribe", () => join(s, "scribe")],
      ["desktop", () => startDesktop(s)],
    ]) {
      start().catch((e) => {
        s.errors[role] = e.message;
        console.error(role, e.message);
      });
    }
  } catch (e) {
    sessions.delete(m.id);
    throw e;
  }
}
export function status(id) {
  const s = sessions.get(id);
  if (!s) return { enabled, active: false };
  if (s.meet)
    return {
      enabled,
      active: !s.finished,
      state: s.state,
      errors: s.errors,
      admitted: !!s.admitted,
      otherParticipants: s.otherParticipants,
    };
  return {
    enabled,
    active: true,
    scribe: s.peers.get("scribe")?.data.receiver?.readyState === 1,
    desktop: !!s.frame && s.peers.has("desktop"),
    control: !!s.password,
    errors: s.errors,
  };
}
export function access(id, control) {
  const s = sessions.get(id);
  if (!s || s.meet) return null;
  if (control)
    return s.password ? { port: s.port, password: s.password } : null;
  return { key: issue(s, "caller") };
}
export async function disconnect(id, end = false) {
  const s = sessions.get(id);
  if (!s) return;
  s.stopped = true;
  if (s.meet) {
    await s.meet;
    sessions.delete(id);
    return;
  }
  sessions.delete(id);
  for (const [key, data] of tickets) if (data.s === s) tickets.delete(key);
  for (const ws of s.peers.values()) ws.close();
  s.unbind?.();
  s.bridge?.stdin.end();
  await Promise.all(["scribe", "desktop"].map((role) => closeBrowser(s, role)));
  if (end && s.name && s.name !== "folio-board")
    await run(["container", "stop", s.name]).catch((e) =>
      console.error(e.message),
    );
}
async function shutdown() {
  await Promise.allSettled([...sessions.keys()].map((id) => disconnect(id)));
  process.exit(0);
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
process.on("exit", () => {
  relay?.kill();
  for (const s of sessions.values()) {
    s.unbind?.();
    s.bridge?.stdin.end();
  }
});
export function upgrade(req, server) {
  const url = new URL(req.url);
  if (
    !enabled ||
    !["http://localhost:4781", "http://127.0.0.1:4781"].includes(
      req.headers.get("origin"),
    )
  )
    return new Response(null, { status: 403 });
  const key = url.searchParams.get("key");
  const data = tickets.get(key);
  tickets.delete(key);
  if (!data || data.s.stopped || !server.upgrade(req, { data }))
    return new Response(null, { status: 403 });
}
export const websocket = {
  idleTimeout: 0,
  maxPayloadLength: 100000,
  open(ws) {
    const { s, role } = ws.data;
    s.peers.get(role)?.close();
    s.peers.set(role, ws);
    send(s, role, { role, id: s.id, secret });
    if (role === "desktop") {
      const audio = spawn(
        "container",
        [
          "exec",
          "-i",
          s.name,
          "pacat",
          "--playback",
          "--device=meeting",
          "--rate=16000",
          "--channels=1",
          "--format=s16le",
          "--raw",
        ],
        { stdio: ["pipe", "ignore", "inherit"] },
      );
      audio.stdin.on("error", () => {});
      audio.on("exit", () => {
        if (s.peers.get(role) === ws)
          s.errors.audio = "Desktop microphone disconnected";
      });
      ws.data.audio = audio;
      if (s.frame) send(s, role, { frame: s.frame });
    }
    if (role === "scribe")
      ws.data.receiver = new WebSocket("ws://127.0.0.1:4784/" + s.id);
    if (role === "caller") {
      for (const name of ["scribe", "desktop"])
        if (s.peers.has(name)) send(s, role, { join: name });
    } else send(s, "caller", { join: role });
  },
  message(ws, raw) {
    const { role, s, audio, receiver } = ws.data;
    if (s.stopped || s.peers.get(role) !== ws) return;
    try {
      const msg = JSON.parse(raw);
      if (
        msg.signal &&
        ((role === "caller" && ["desktop", "scribe"].includes(msg.to)) ||
          (role !== "caller" && msg.to === "caller"))
      )
        return send(s, msg.to, { signal: msg.signal, from: role });
      if (role === "desktop" && msg.step === true && s.bridge?.stdin.writable) {
        s.bridge.stdin.write("step\n");
        return;
      }
      if (
        role === "scribe" &&
        typeof msg.chat === "string" &&
        msg.chat.length <= 500
      ) {
        answer(s.id, msg.chat)
          .then((reply) => send(s, "scribe", { reply }))
          .catch(() =>
            send(s, "scribe", { reply: "Workspace update failed." }),
          );
        return;
      }
      if (typeof msg.chunk !== "string" || msg.chunk.length > 48000) return;
      forward(s, role, msg.chunk, "Local caller");
    } catch {
      ws.close(1003);
    }
  },
  close(ws) {
    const { s, role, audio, receiver } = ws.data;
    audio?.stdin.end();
    receiver?.close();
    if (s.peers.get(role) === ws) {
      s.peers.delete(role);
      if (role === "caller") {
        for (const bot of ["desktop", "scribe"]) send(s, bot, { leave: role });
      } else if (!s.stopped) s.errors[role] = role + " disconnected";
    }
  },
};
