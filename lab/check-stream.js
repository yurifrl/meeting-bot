// Run explicitly in the local test cluster. Input is synthetic 16 kHz mono PCM.
import { create, db } from "../db.js";
import { speechFrame } from "../media.js";
if (!process.env.AUDIO_WS || !process.env.STUDIO_DB)
  throw Error("Set AUDIO_WS and STUDIO_DB for the test services");
const pcm = Buffer.from(await Bun.stdin.arrayBuffer());
if (!pcm.length || pcm.length > 320000)
  throw Error("Provide up to ten seconds of synthetic speech");
const id = await create("Speech pipeline verification");
const ws = new WebSocket(process.env.AUDIO_WS + "/" + id);
try {
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(Error("Transcriber unavailable"));
    setTimeout(() => reject(Error("Connection timed out")), 5000).unref();
  });
  for (let i = 0; i < pcm.length; i += 8192)
    ws.send(
      speechFrame(
        pcm.subarray(i, i + 8192).toString("base64"),
        "Test speech",
        Math.floor(i / 32),
      ),
    );
  ws.close();
  for (let i = 0; i < 60; i++) {
    await Bun.sleep(500);
    const [s] =
      await db`select body,lang from segments where meeting=${id} limit 1`;
    if (s) {
      console.log(s);
      break;
    }
    if (i === 59) throw Error("Transcript did not arrive");
  }
} finally {
  ws.close();
  await db`update meetings set closed=true where id=${id}`;
  await db.close();
}
