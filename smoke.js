import { strict as assert } from "node:assert";
const url = "http://127.0.0.1:4781/";
async function call(path, body) {
  const res = await fetch(
    url + path,
    body
      ? {
          method: "POST",
          headers: { "X-Studio": "1" },
          body: body instanceof Blob ? body : JSON.stringify(body),
        }
      : {},
  );
  assert.equal(res.status, 200, path);
  return res.json();
}
const id = await call("meetings", { title: "Audio lab · synthetic voice" });
const chunk = (await Bun.file(".local/sample.pcm").bytes()).toBase64();
async function send(port, trigger) {
  const ws = new WebSocket("ws://127.0.0.1:" + port + "/" + id);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const ack = new Promise(
    (resolve) => (ws.onmessage = (e) => resolve(JSON.parse(e.data))),
  );
  ws.send(
    JSON.stringify({
      trigger: "realtime_audio." + trigger,
      data: {
        participant_uuid: "Speaker A",
        timestamp_ms: 0,
        sample_rate: 16000,
        chunk,
      },
    }),
  );
  if (port === 4785)
    assert.equal((await ack).received, Buffer.from(chunk, "base64").length);
  ws.close();
}
await Promise.all([send(4784, "per_participant"), send(4785, "mixed")]);
await send(4784, "per_participant");
await call(id + "/audio", Bun.file(".local/sample.aiff"));
await call(id + "/line", { text: "Decision: Verify the retry path." });
await call(id + "/line", { text: "/block Checkout" });
await Bun.sleep(3500);
const m = await call(id);
console.log(id, m.segments, m.docs);
assert.equal(m.segments.length, 4);
assert.match(
  m.segments.find((s) => s.speaker === "Speaker A").body,
  /payment/i,
);
assert.match(m.docs.notes.content, /Verify/);
assert.equal(m.docs.canvas.content.length, 1);
const stale = await fetch(url + id + "/notes", {
  method: "POST",
  headers: { "X-Studio": "1" },
  body: JSON.stringify({ revision: 0, content: "stale" }),
});
assert.equal(stale.status, 409);
console.log(
  "Passed both audio streams, replay, offline upload, notes, canvas and stale revision handling",
);
