import { expect, mock, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { debugAudio } from "./debug-audio.js";
import { speech } from "./speech.js";

test("only valid Meet recordings on the active handoff are copied to the debugger", async () => {
  const wav = Buffer.from(
    "524946462c00000057415645666d74201000000001000100803e0000007d000002001000646174610800000000000100ffff0000",
    "hex",
  );
  const meet = mock();
  const send = mock(async () =>
    Response.json({ language: "en", segments: [] }),
  );
  const post = (source, revision = 3, body = wav) =>
    speech(
      new Request("http://gateway/speech", {
        method: "POST",
        headers: {
          "Content-Type": "audio/wav",
          "X-Folio-Revision": String(revision),
          ...(source && { "X-Folio-Source": source }),
        },
        body,
      }),
      () => 3,
      new AbortController().signal,
      { meet, send },
    );
  expect((await post("admin_voice")).status).toBe(200);
  expect((await post()).status).toBe(200);
  expect((await post("meet", 2)).status).toBe(409);
  expect((await post("meet", 3, Buffer.alloc(44))).status).toBe(400);
  expect(meet).not.toHaveBeenCalled();
  expect((await post("meet")).status).toBe(200);
  expect(meet.mock.calls).toEqual([[wav.subarray(44)]]);
  expect(send).toHaveBeenCalledTimes(3);
});

test("private socket frames live inputs and bounds playback even across split reads", async () => {
  const runtime = mkdtempSync(tmpdir() + "/folio-");
  const path = runtime + "/debug-audio.sock";
  const received = [];
  const stopped = Promise.withResolvers();
  const { server, meet, microphone } = debugAudio(runtime, (packet) => {
    received.push(packet);
    if (received.length === 3) stopped.resolve();
  });
  let client;
  try {
    await once(server, "listening");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    meet(Buffer.of(0, 1)); // No buffered history for a future debugger.
    const connected = once(server, "connection");
    client = createConnection(path);
    await connected;
    for (const invalid of [
      Buffer.of(2),
      Buffer.of(2, 3),
      Buffer.of(3, 0, 0),
      Buffer.alloc(8195, 2),
    ])
      expect(microphone(invalid)).toBe(false);
    const mic = Buffer.alloc(8193, 2);
    const bytes = [];
    const ready = Promise.withResolvers();
    client.on("data", (part) => {
      bytes.push(part);
      if (Buffer.concat(bytes).length >= 8204) ready.resolve();
    });
    meet(Buffer.of(1, 2));
    expect(microphone(mic)).toBe(true);
    await ready.promise;
    expect(Buffer.concat(bytes)).toEqual(
      Buffer.concat([Buffer.of(0, 0, 0, 3, 1, 1, 2, 0, 0, 32, 1), mic]),
    );

    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(640001);
    const play = Buffer.alloc(640001, 3);
    client.write(prefix.subarray(0, 2));
    await Bun.sleep(5);
    const oversized = Buffer.from(prefix);
    oversized.writeUInt32BE(640003);
    client.write(
      Buffer.concat([
        prefix.subarray(2),
        play,
        Buffer.of(0, 0, 0, 1, 4),
        oversized,
      ]),
    );
    await stopped.promise;
    expect(received).toEqual([play, Buffer.of(4), Buffer.of(4)]);
  } finally {
    client?.destroy();
    server.close();
    rmSync(runtime, { force: true, recursive: true });
  }
});
