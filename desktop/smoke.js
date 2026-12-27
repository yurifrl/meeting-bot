const url = "ws://127.0.0.1:8080/stream";
const unauthenticated = await fetch(url.replace("ws:", "http:"));
if (unauthenticated.status !== 403) throw Error("Unprotected desktop");
const ws = new WebSocket(url, {
  headers: { Authorization: "Bearer " + process.env.FOLIO_DESKTOP_KEY },
});
ws.binaryType = "arraybuffer";
setTimeout(() => process.exit(1), 15000);
ws.onmessage = ({ data }) => {
  const packet = new Uint8Array(data);
  if (packet[0] !== 1 || packet.length < 1000) process.exit(1);
  console.log("TailRemote keyframe", packet.length);
  ws.close();
  process.exit(0);
};
