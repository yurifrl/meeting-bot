import { monitor } from "./meet/session.js";
import { startSpeaker } from "./meet/audio.js";
import { installTools, leaveMeeting, runTool } from "./meet/tools.js";
import { adminVoice } from "./meet/admin-voice.js";
import { transcription } from "./stream.js";
import { db, appendChat } from "./db.js";
import { speechFrame } from "./media.js";
// Local Apple Containers driver. Never pass user-provided commands, or names.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { bindBoard } from "./board.js";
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
      !key.startsWith("FREEFALL_") &&
      !key.endsWith("_API_KEY") &&
      !["STUDIO_DB", "FOLIO_ADMIN_PASSWORD"].includes(key),
  ),
);
async function run(args, { timeout = 30000, input, env = process.env } = {}) {
  const p = Bun.spawn(args, {
    env,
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
function runBrowser(s, role, args, input) {
  const name = "folio-" + role + "-" + s.id.slice(0, 12);
  return run(["agent-browser", "--session", name, ...args], {
    env: s.speaker?.env ?? browserEnv,
    input,
    // Bound a stalled capture read without shortening sign-in or navigation.
    timeout: s.admitted && input !== undefined ? 7000 : undefined,
  });
}
function browser(s, role, ...args) {
  const chrome =
    process.env.CHROME_EXECUTABLE ||
    (process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : "/usr/bin/chromium");
  return runBrowser(s, role, [
    "--executable-path",
    chrome,
    "--args",
    [
      ...(role === "meet" ? ["--deny-permission-prompts", "--lang=en-US"] : []),
      ...(role === "meet" && !s.speaker ? ["--mute-audio"] : []),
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
  return runBrowser(s, role, ["close"]).catch(() => {});
}
function send(s, role, msg) {
  s.peers.get(role)?.send(JSON.stringify(msg));
}
async function startDesktop(s) {
  const { name } = s;
  const inspect = await run(["container", "inspect", name]).catch(() => null);
  if (!inspect) {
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
        "folio-desktop:lab",
      ],
      { timeout: 90000 },
    );
  } else if (JSON.parse(inspect)[0].status.state !== "running")
    await run(["container", "start", name]);
  requireLive(s);
  await run([
    "container",
    "exec",
    name,
    "sh",
    "-c",
    "until xdotool getdisplaygeometry; do sleep 0.2; done",
  ]);
  requireLive(s);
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

async function monitorMeet(s, code, desktops) {
  if (process.platform === "linux" && process.env.BROWSER_HEADED !== "1") {
    s.state = "Starting Meet audio";
    try {
      s.speaker = await startSpeaker(() => {
        if (s.stopped || s.finished) return;
        s.errors.meet = "Meet audio stopped. Reconnect to restore it.";
        s.stopped = true;
      });
    } catch {
      s.errors.meet = "Could not start the Meet speaker.";
      s.state = "Disconnected";
      s.finished = true;
      return;
    }
  }
  try {
    if (s.stopped) {
      s.state = "Disconnected";
      s.finished = true;
      return;
    }
    const speech = transcription(
      s.id,
      () => {
        s.errors.speech =
          "Some speech could not be transcribed. The transcript may have gaps.";
      },
      (text, at) => {
        s.forward?.("speech", text, s.start + at);
      },
      db,
      {
        desktopSpeech: (wav) =>
          s.admitted && !s.stopped ? s.freefall?.transcribe(wav) : undefined,
        authority: () => s.freefall?.turn(),
      },
    );
    const command = (...args) =>
      args.includes("--init-script")
        ? browser(s, "meet", ...args)
        : runBrowser(s, "meet", args);
    async function evaluate(script) {
      const out = await runBrowser(
        s,
        "meet",
        ["--json", "eval", "--stdin"],
        script,
      );
      return JSON.parse(out).data.result;
    }
    if (desktops) installTools(s, code, command, desktops);
    await monitor(s, code, command, speech, evaluate);
  } finally {
    await s.speaker?.close().catch(() => {
      s.errors.meet ??= "Could not clean up the Meet speaker.";
    });
  }
}

export async function connect(m, desktops) {
  if (!enabled || (meetOnly && !m.code)) throw Error("Call type unavailable");
  if (m.closed || m.source !== "local") throw Error("Meeting unavailable");
  if (sessions.has(m.id) && !sessions.get(m.id).finished) return;
  if (m.code) {
    const s = {
      id: m.id,
      listener: crypto.randomUUID(),
      start: new Date(m.created).getTime(),
      errors: {},
      state: null,
    };
    if (process.env.FOLIO_ADMIN_ORIGIN) {
      s.saveChat = (row) => appendChat(db, m.id, row, m.code);
      s.invited = m.invited;
    }
    sessions.set(m.id, s);
    s.meet = monitorMeet(s, m.code, desktops);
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
    s.name = "folio-lab-" + s.id;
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
export function meetingTool(id, name, listener) {
  const s = sessions.get(id);
  return s?.listener === listener && runTool(s, name);
}
export function meetingVoice(id, req, valid) {
  const s = sessions.get(id);
  const listener = req.headers.get("X-Folio-Listener");
  return adminVoice(
    s,
    req,
    () => s?.listener === listener && sessions.get(id) === s && valid(),
  );
}
export function status(id) {
  const s = sessions.get(id);
  if (!s) return { enabled, active: false };
  if (s.meet)
    return {
      enabled,
      listener: s.listener,
      active: !s.finished,
      state: s.state,
      errors: s.errors,
      admitted: !!s.admitted,
      presentation: s.presentation?.status,
      freefall: s.freefall?.status,
      leaveReason: s.leaveReason,
      otherParticipants: s.otherParticipants,
    };
  return {
    enabled,
    active: true,
    scribe: s.peers.get("scribe")?.data.receiver?.readyState === 1,
    desktop: !!s.frame && s.peers.has("desktop"),
    errors: s.errors,
  };
}
export function access(id) {
  const s = sessions.get(id);
  if (!s || s.meet) return null;
  return { key: issue(s, "caller") };
}
export async function disconnect(id, end = false) {
  const s = sessions.get(id);
  if (!s) return;
  if (s.meet) {
    // Cancel tools immediately, then drain the old browser, speech and chat
    // before the same workspace can accept a new Listener.
    const running = !s.stopped && !s.finished;
    leaveMeeting(s, s.leaveReason);
    await s.meet;
    // Do not let another attempt bypass an unconfirmed browser shutdown.
    if (!s.browserCloseFailed && sessions.get(id) === s) sessions.delete(id);
    return { running, browserCloseFailed: !!s.browserCloseFailed };
  }
  s.stopped = true;
  sessions.delete(id);
  for (const [key, data] of tickets) if (data.s === s) tickets.delete(key);
  for (const ws of s.peers.values()) ws.close();
  s.unbind?.();
  s.bridge?.stdin.end();
  await Promise.all(["scribe", "desktop"].map((role) => closeBrowser(s, role)));
  if (end && s.name)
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
