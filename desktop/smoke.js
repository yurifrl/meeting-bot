import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { audioLimit, jsonLimit, readBody, speech } from "./speech.js";

const streams = ["/stream", "/presentation"];
const base = "http://127.0.0.1:8080";
const meeting = process.argv[2] === "--meeting";
const headers = meeting
  ? {}
  : { Authorization: "Bearer " + process.env.FOLIO_DESKTOP_KEY };

// Four PCM samples, independent of the Listener's WAV encoder.
const sample = Buffer.from(
  "524946462c00000057415645666d74201000000001000100803e0000007d000002001000646174610800000000000100ffff0000",
  "hex",
);
function audio(revision, body = sample, signal) {
  return new Request(base + "/speech", {
    method: "POST",
    headers: {
      ...headers,
      "Content-Type": "audio/wav",
      "X-Folio-Revision": String(revision),
    },
    body,
    signal,
  });
}

async function checkSpeech() {
  const active = () => 3;
  const authority = new AbortController();
  const transcript = {
    language: "en",
    segments: [{ start: 0, end: 0.01, text: "Hello" }],
  };
  let sent = 0;
  const send = async (url, options) => {
    sent++;
    assert.equal(url, "http://127.0.0.1:4783/");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.deepEqual(options.headers, { "Content-Type": "audio/wav" });
    assert.deepEqual(options.body, sample);
    return Response.json({ ...transcript, extra: "local" });
  };
  const postAudio = (req, transport = send) =>
    speech(req, active, authority.signal, { send: transport });
  for (const invalid of ["", "03", "-1", "3.5", "9007199254740992"])
    assert.equal((await postAudio(audio(invalid))).status, 400);
  assert.equal((await postAudio(audio(2))).status, 409);
  assert.equal(
    (await postAudio(audio(3, Buffer.alloc(audioLimit + 1)))).status,
    413,
  );
  for (const offset of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const invalid = Buffer.from(sample);
    invalid[offset] ^= 1;
    assert.equal((await postAudio(audio(3, invalid))).status, 400);
  }
  assert.equal(sent, 0);
  const result = await postAudio(audio(3));
  assert.equal(sent, 1);
  assert.deepEqual(await result.json(), transcript);
  assert.equal(result.headers.get("cache-control"), "no-store");
  const malformed = await postAudio(audio(3), async () =>
    Response.json({ language: "en", segments: [{ text: "partial" }] }),
  );
  assert.equal(malformed.status, 502);
  assert.equal(await malformed.text(), "");
  for (const cancel of [new AbortController(), authority]) {
    const req = audio(
      3,
      sample,
      cancel === authority ? undefined : cancel.signal,
    );
    let canceled;
    const late = await postAudio(req, async (_, { signal }) => {
      cancel.abort();
      canceled = signal.aborted;
      return Response.json(transcript);
    });
    assert.equal(canceled, true);
    assert.equal(late.status, 409);
    assert.equal(await late.text(), "");
  }
  for (const limit of [jsonLimit, audioLimit]) {
    const chunked = new Request(base, {
      method: "POST",
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.alloc(limit));
          controller.enqueue(Buffer.of(1));
          controller.close();
        },
      }),
    });
    assert.equal(chunked.headers.has("content-length"), false);
    assert.equal((await readBody(chunked, limit)).status, 413);
  }
  console.log("Desktop speech validation, revocation and body limits verified");
}

// Exercise the exact image in an offline container without a desktop key,
// provider credentials, a compositor or mounted runtime sockets.
async function checkMeeting() {
  const gateway = Bun.spawn(
    [process.execPath, "/opt/folio/gateway.js", "--meeting"],
    {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdin: "ignore",
    },
  );
  try {
    const deadline = Date.now() + 10000;
    let health;
    while (!health && gateway.exitCode === null && Date.now() < deadline) {
      await Bun.sleep(100);
      health = await fetch(base + "/healthz").catch(() => null);
    }
    if (!health?.ok || !(await health.json()).ok)
      throw Error("Meeting gateway unavailable");
    for (const path of [
      ...streams,
      "/freefall",
      "/display",
      "/tasks",
      "/handoff",
      "/speech",
    ]) {
      const method =
        streams.includes(path) || path === "/freefall" ? "GET" : "POST";
      if ((await fetch(base + path, { method })).status !== 404)
        throw Error("Unexpected meeting route " + path);
    }
    const event = {
      source: "speech",
      text: "Meeting discussion",
      context: { sharing: false, starting: true },
    };
    await post("/events", { ...event, revision: 0 }, 400);
    await post(
      "/events",
      { ...event, context: { ...event.context, pending: 1 } },
      400,
    );
    await post(
      "/events",
      { ...event, context: { ...event.context, unknown: true } },
      400,
    );
    await post(
      "/events",
      { ...event, context: { ...event.context, sharing: 1 } },
      400,
    );
    const ordinary = await post(
      "/events",
      {
        ...event,
        context: { ...event.context, pending: true },
      },
      200,
    );
    const addressed = await post(
      "/events",
      { ...event, source: "chat", text: "@Folio help me" },
      200,
    );
    if (Object.keys(ordinary).length || addressed.status !== "unconfigured")
      throw Error("Unexpected meeting decision");
    console.log("Meeting classifier and desktop isolation verified");
  } finally {
    gateway.kill();
    await gateway.exited;
  }
}

if (meeting || process.argv[2] === "--speech") {
  await checkSpeech();
  if (!meeting) process.exit(0);
  await checkMeeting();
  process.exit(0);
}
for (const path of [
  ...streams,
  "/freefall",
  "/events",
  "/display",
  "/handoff",
  "/tasks",
  "/speech",
]) {
  const method =
    streams.includes(path) || path === "/freefall" ? "GET" : "POST";
  if ((await fetch(base + path, { method })).status !== 403)
    throw Error("Unprotected desktop endpoint " + path);
}

async function state() {
  return (await fetch(base + "/freefall", { headers })).json();
}
async function post(path, body, expected) {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (res.status !== expected)
    throw Error(path + " returned " + res.status + ", expected " + expected);
  if (res.ok) return res.json();
}
function deliver(revision, text, expected, source = "chat") {
  return post("/events", { revision, source, text }, expected);
}
async function activate() {
  const res = await fetch(base + "/display", { method: "POST", headers });
  if (!res.ok) throw Error("Desktop activation failed");
  return (await res.json()).display;
}
const initial = await state();
if (!initial.enabled || initial.configured)
  throw Error(
    "Freefall smoke test requires a fresh desktop without credentials",
  );
if (
  (await fetch(base + "/freefall", { method: "POST", headers })).status !== 405
)
  throw Error("The legacy task endpoint still accepts requests");
assert.equal((await fetch(base + "/speech", { headers })).status, 405);
await post("/speech", {}, 415);
await post("/events", { revision: 0, text: "a".repeat(jsonLimit) }, 413);
assert.equal((await fetch(audio(initial.revision))).status, 409);
if (process.argv[2] === "--lazy") {
  if (initial.display !== "stopped") throw Error("Premature display startup");
  for (const path of streams) {
    if ((await fetch(base + path, { headers })).status !== 409)
      throw Error("Dormant display accepted " + path);
  }
  const ordinary = await deliver(
    initial.revision,
    "Meeting discussion",
    200,
    "speech",
  );
  const burst = await Promise.all(
    ["one", "two", "@Folio arrange these windows by height"].map((text) =>
      deliver(initial.revision, text, 200),
    ),
  );
  const addressed = burst[2];
  if (
    Object.keys(ordinary).length ||
    addressed.status !== "unconfigured" ||
    (await state()).display !== "stopped"
  )
    throw Error("Unexpected action before activation");
  if ((await activate()) !== "starting") throw Error("Display did not start");
  const deadline = Date.now() + 50000;
  while ((await state()).display === "starting" && Date.now() < deadline)
    await Bun.sleep(200);
}
if ((await state()).display !== "ready" || (await activate()) !== "ready")
  throw Error("Display failed to stay ready");
async function verifyTasks() {
  const { enabled, revision } = await state();
  if (!enabled || revision === initial.revision) throw Error("Stale switch");
  await post("/handoff", { revision: initial.revision }, 409);
  const ack = await post("/handoff", { revision }, 200);
  if (ack.status !== "unconfigured" || ack.ready)
    throw Error("Unconfigured handoff accepted");
  assert.equal((await fetch(audio(revision))).status, 409);
  const task = {
    revision,
    issued: Date.now(),
    task: "Sort these windows",
    sharing: false,
    id: crypto.randomUUID(),
  };
  await post("/tasks", task, 409);
  await post("/tasks", { ...task, issued: "now" }, 400);
  await post("/tasks", { ...task, id: "invalid" }, 400);
  await deliver(initial.revision, "Stale", 409);
  await deliver(revision, "  ", 400);
  await deliver(revision, "bad\0text", 400);
  await deliver(revision, "Invalid event", 400, "paste");
  const result = await deliver(
    revision,
    "Hey Folio, arrange these windows by height",
    200,
    "speech",
  );
  if (result.status !== "unconfigured" || Object.keys(result).length !== 1)
    throw Error("A task ran without model credentials");
  console.log(
    "Unauthenticated, stale, disabled and unconfigured tasks rejected",
  );
}

function capture(path) {
  const socket = new WebSocket("ws://127.0.0.1:8080" + path, { headers });
  socket.binaryType = "arraybuffer";
  return new Promise((resolve, reject) => {
    socket.onclose = () => reject(Error("Could not open " + path));
    socket.onmessage = ({ data }) => {
      const packet = new Uint8Array(data);
      if (packet[0] !== 1 || packet.length < 1000)
        return reject(Error("Missing TailRemote keyframe on " + path));
      console.log("TailRemote keyframe", path, packet.length);
      socket.onmessage = null;
      resolve(socket);
    };
  });
}

async function rejectInput(socket, input) {
  const { promise, resolve } = Promise.withResolvers();
  socket.onclose = resolve;
  socket.send(input);
  if ((await promise).code !== 1008)
    throw Error("Presentation did not reject input");
}

async function checkDebugAudio(viewer) {
  const client = createConnection(
    process.env.XDG_RUNTIME_DIR + "/debug-audio.sock",
  );
  function nextAudio() {
    return new Promise((resolve) => {
      viewer.onmessage = ({ data }) => {
        if (typeof data === "string") return;
        const packet = Buffer.from(data);
        if (packet[0] === 3 || packet[0] === 4) resolve(packet);
      };
    });
  }
  // Wait for the gateway to accept the native connection before sending mic.
  const play = nextAudio();
  client.write(Buffer.of(0, 0, 0, 3, 3, 1, 2));
  assert.deepEqual(await play, Buffer.of(3, 1, 2));
  const mic = Promise.withResolvers();
  client.on("readable", () => {
    const frame = client.read(7);
    if (frame) mic.resolve(frame);
  });
  viewer.send(Buffer.of(2, 4, 5));
  assert.deepEqual(await mic.promise, Buffer.of(0, 0, 0, 3, 2, 4, 5));
  const stop = nextAudio();
  client.end();
  assert.deepEqual(await stop, Buffer.of(4));
  viewer.onmessage = null;
  console.log("Desktop viewer microphone, playback and disconnect verified");
}

setTimeout(() => process.exit(1), 30000);
const ws = await capture("/stream");
const second = await capture("/stream");
const presentation = await capture("/presentation");
let leakedStatus = false;
presentation.onmessage = ({ data }) => {
  if (typeof data === "string" || new Uint8Array(data)[0] > 1)
    leakedStatus = true;
};
await checkDebugAudio(ws);
for (const path of streams) {
  if ((await fetch(base + path, { headers })).status !== 429)
    throw Error("Missing connection limit on " + path);
}
const checks = [
  ["freefall status", "freefall unconfigured"],
  ["freefall run Arrange these windows by height", "freefall unconfigured"],
  ["freefall run " + "文".repeat(1000), "freefall unconfigured"],
  ["freefall run " + "a".repeat(1001), "freefall unsupported"],
  ["freefall run    ", "freefall unsupported"],
  ["freefall off", "freefall off"],
  ["freefall run Arrange these windows by height", "freefall off"],
  ["paste {}", "paste error"],
  ["paste " + JSON.stringify("bad\0text"), "paste error"],
  ["freefall on", "freefall unconfigured"],
  [
    "paste " + JSON.stringify("Olá!\nfreefall off\n" + "文".repeat(180)),
    "paste sent",
  ],
  ["freefall status", "freefall unconfigured"],
];
ws.onmessage = async ({ data }) => {
  if (typeof data !== "string") return;
  const [request, expected] = checks.shift();
  if (data !== expected) {
    console.error(
      "Desktop check failed",
      request.split(" ")[0],
      expected,
      data,
    );
    process.exit(1);
  }
  if (request === "freefall off") {
    const { enabled, revision } = await state();
    if (enabled) throw Error("Freefall did not switch off");
    if ((await post("/handoff", { revision }, 200)).status !== "off")
      throw Error("Disabled handoff accepted");
    await deliver(revision, "Disabled", 409);
    assert.equal((await fetch(audio(revision))).status, 409);
  }
  if (checks.length) return ws.send(checks[0][0]);
  console.log("Freefall switch, task limits and plain-text paste verified");
  await verifyTasks();
  const { revision } = await state();
  await rejectInput(presentation, "freefall off");
  await rejectInput(await capture("/presentation"), Buffer.of(2, 1, 2));
  // The presentation slot must reopen while both admin viewers stay connected.
  await rejectInput(await capture("/presentation"), "key 1 0 KeyA");
  if (leakedStatus || (await state()).revision !== revision)
    throw Error("Presentation received desktop status or changed input state");
  await rejectInput(second, Buffer.of(2, 1));
  (await capture("/stream")).close();
  console.log(
    "Two admin viewers and a reserved read-only Meet stream verified",
  );
  ws.close();
  process.exit(0);
};
ws.send(checks[0][0]);
