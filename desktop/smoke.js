const url = "ws://127.0.0.1:8080/stream";
const unauthenticated = await fetch(url.replace("ws:", "http:"));
if (unauthenticated.status !== 403) throw Error("Unprotected desktop");
const ws = new WebSocket(url, {
  headers: { Authorization: "Bearer " + process.env.FOLIO_DESKTOP_KEY },
});
ws.binaryType = "arraybuffer";
setTimeout(() => process.exit(1), 20000);
const checks = [
  ["status", "on"],
  ["run open Terminal", "unsupported"],
  ["run press ctrl+alt+t", "unsupported"],
  ["off", "off"],
  ["run type blocked", "off"],
  ["on", "on"],
  ["run scroll down", "sent"],
];
let frame = false;
ws.onmessage = ({ data }) => {
  if (!frame) {
    const packet = new Uint8Array(data);
    if (packet[0] !== 1 || packet.length < 1000) process.exit(1);
    console.log("TailRemote keyframe", packet.length);
    frame = true;
  } else {
    if (typeof data !== "string") return;
    const [request, expected] = checks.shift();
    if (data !== "freefall " + expected) {
      console.error("Freefall check failed", request, data);
      process.exit(1);
    }
  }
  if (checks.length) return ws.send("freefall " + checks[0][0]);
  console.log("Freefall ready, unsafe commands rejected, off switch verified");
  ws.close();
  process.exit(0);
};
