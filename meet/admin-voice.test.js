import { expect, mock, spyOn, test } from "bun:test";
import { wav } from "../media.js";
import { adminVoice } from "./admin-voice.js";

function setup() {
  const turn = new AbortController();
  const valid = mock(() => true);
  const room = {
    admitted: true,
    forward: mock(),
    saveChat: mock(),
    freefall: {
      turn: () => turn.signal,
      status: { state: "ready" },
      transcribe: mock(async () => ({
        segments: [{ text: "Open" }, { text: "the folder." }],
      })),
    },
  };
  const input = wav(Buffer.alloc(32000, 1));
  const send = (body = input, type = "audio/wav") =>
    adminVoice(
      room,
      new Request("https://folio.example.org/meeting/voice", {
        method: "POST",
        headers: { "Content-Type": type },
        body,
      }),
      valid,
    );
  return { room, send, valid, turn, input };
}

test("admin voice sends one direct request per recording without delaying another or writing chat", async () => {
  const { room, send, input } = setup();
  room.forward.mockReturnValue(new Promise(() => {}));
  for (let i = 0; i < 2; i++) {
    const res = await send();
    expect(res.status).toBe(202);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { id, text } = await res.json();
    expect(text).toBe("Open the folder.");
    expect(id).toBeString();
    expect(room.forward.mock.calls[i][3]).toBe(id);
    expect(room.freefall.transcribe.mock.calls[i]).toEqual([
      input,
      "admin_voice",
    ]);
    expect(room.forward.mock.calls[i].slice(0, 2)).toEqual([
      "admin_voice",
      "Open the folder.",
    ]);
  }
  expect(room.forward).toHaveBeenCalledTimes(2);
  expect(room.saveChat).not.toHaveBeenCalled();
});

test("desktop startup uses the standalone recognizer and silence dispatches nothing", async () => {
  const { room, send, input } = setup();
  room.freefall.transcribe.mockResolvedValue(undefined);
  const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ segments: [] }),
  );
  try {
    expect((await send()).status).toBe(422);
    expect(fetcher.mock.calls[0][1].body).toEqual(input);
    expect(room.forward).not.toHaveBeenCalled();
  } finally {
    fetcher.mockRestore();
  }
});

test("invalid, oversized or disabled recordings never reach a recognizer", async () => {
  const { room, send, input, valid } = setup();
  expect((await send(input, "text/plain")).status).toBe(415);
  expect((await send(Buffer.alloc(80))).status).toBe(400);
  expect((await send(wav(Buffer.alloc(640002)))).status).toBe(413);
  valid.mockReturnValueOnce(false);
  expect((await send()).status).toBe(409);
  room.freefall.status.state = "off";
  expect((await send()).status).toBe(409);
  room.freefall.status.state = "ready";
  room.admitted = false;
  expect((await send()).status).toBe(409);
  expect(room.freefall.transcribe).not.toHaveBeenCalled();
  expect(room.forward).not.toHaveBeenCalled();
});

test("replaced desktop, logout and departure each discard an in-flight recording", async () => {
  for (const revoke of ["desktop", "logout", "leave"]) {
    const { room, send, turn, valid } = setup();
    const started = Promise.withResolvers();
    const held = Promise.withResolvers();
    room.freefall.transcribe.mockImplementation(async () => {
      started.resolve();
      return held.promise;
    });
    const pending = send();
    await started.promise;
    expect((await send()).status).toBe(409);
    if (revoke === "desktop") turn.abort();
    if (revoke === "logout") valid.mockReturnValue(false);
    if (revoke === "leave") room.stopped = true;
    held.resolve({ segments: [{ text: "Share the screen" }] });
    expect((await pending).status).toBe(409);
    expect(room.forward).not.toHaveBeenCalled();
  }
});
