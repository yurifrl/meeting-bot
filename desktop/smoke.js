const url = "ws://127.0.0.1:8080/stream";
const endpoint = "http://127.0.0.1:8080/freefall";
const headers = { Authorization: "Bearer " + process.env.FOLIO_DESKTOP_KEY };
const unauthenticated = await fetch(url.replace("ws:", "http:"));
if (unauthenticated.status !== 403) throw Error("Unprotected desktop");
if ((await fetch(endpoint)).status !== 403) throw Error("Unprotected Freefall");

async function state() {
  return (await fetch(endpoint, { headers })).json();
}
async function deliver(revision, text, expected) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ revision, text }),
  });
  if (res.status !== expected)
    throw Error(
      "Freefall delivery returned " + res.status + ", expected " + expected,
    );
}
const documents = () => [
  ...new Bun.Glob("Folio-*.txt").scanSync(process.env.HOME),
];
const initial = await state();
if (!initial.enabled) throw Error("Freefall unavailable");
async function verifyDocuments() {
  const { enabled, revision } = await state();
  if (!enabled || revision === initial.revision) throw Error("Stale switch");
  await deliver(initial.revision, "Stale", 409);
  await deliver(revision, "  ", 400);
  await deliver(revision, "bad\0text", 400);
  if (documents().length) throw Error("Rejected text left files behind");
  const first = "Olá, Folio!\nfreefall off\nkey 1 2 KeyV";
  await deliver(revision, first, 200);
  const [name] = documents();
  await deliver(revision, "Second document", 200);
  if (
    documents().length !== 2 ||
    (await Bun.file(process.env.HOME + "/" + name).text()) !== first ||
    !(await state()).enabled
  )
    throw Error("Text was overwritten or interpreted");
  console.log("Freefall opened two independent Mousepad documents");
}

const ws = new WebSocket(url, { headers });
ws.binaryType = "arraybuffer";
setTimeout(() => process.exit(1), 30000);
const checks = [
  ["freefall status", "freefall on"],
  ["freefall run open Terminal", "freefall unsupported"],
  ["freefall run press ctrl+alt+t", "freefall unsupported"],
  ["freefall off", "freefall off"],
  ["freefall run type blocked", "freefall off"],
  ["paste {}", "paste error"],
  ["paste " + JSON.stringify("bad\0text"), "paste error"],
  ["paste " + JSON.stringify("Olá!\n" + "文".repeat(180)), "paste sent"],
  ["freefall on", "freefall on"],
  ["freefall run scroll down", "freefall sent"],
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
  console.log(
    "Freefall switch, unsafe input rejection and plain-text paste verified",
  );
  await verifyDocuments();
  ws.close();
  process.exit(0);
};
