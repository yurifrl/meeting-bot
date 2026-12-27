const url = "ws://127.0.0.1:8080/stream";
const base = "http://127.0.0.1:8080";
const headers = { Authorization: "Bearer " + process.env.FOLIO_DESKTOP_KEY };
for (const path of ["/stream", "/freefall", "/events", "/display"]) {
  const method = path === "/events" || path === "/display" ? "POST" : "GET";
  if ((await fetch(base + path, { method })).status !== 403)
    throw Error("Unprotected desktop endpoint " + path);
}

async function state() {
  return (await fetch(base + "/freefall", { headers })).json();
}
async function deliver(revision, text, expected, source = "chat") {
  const res = await fetch(base + "/events", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ revision, source, text }),
  });
  if (res.status !== expected)
    throw Error(
      "Freefall delivery returned " + res.status + ", expected " + expected,
    );
  if (res.ok) return res.json();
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
if (process.argv[2] === "--lazy") {
  if (initial.display !== "stopped") throw Error("Premature display startup");
  if ((await fetch(base + "/stream", { headers })).status !== 409)
    throw Error("Dormant display accepted a stream");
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

const ws = new WebSocket(url, { headers });
ws.binaryType = "arraybuffer";
setTimeout(() => process.exit(1), 30000);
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
let frame = false;
ws.onmessage = async ({ data }) => {
  if (!frame) {
    const packet = new Uint8Array(data);
    if (packet[0] !== 1 || packet.length < 1000) process.exit(1);
    console.log("TailRemote keyframe", packet.length);
    frame = true;
  } else {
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
      await deliver(revision, "Disabled", 409);
    }
  }
  if (checks.length) return ws.send(checks[0][0]);
  console.log("Freefall switch, task limits and plain-text paste verified");
  await verifyTasks();
  ws.close();
  process.exit(0);
};
