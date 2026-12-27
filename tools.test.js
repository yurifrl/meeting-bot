import { test, expect } from "bun:test";
import { decode, bufferSpeech, streamSettings } from "./media.js";
import { boardChange } from "./tools.js";
test("role selection", () => {
  expect(streamSettings("desktop", "local").audio.sample_rate).toBe(16000);
  expect(
    streamSettings("transcriber", "local").per_participant_audio,
  ).toBeDefined();
  expect(() =>
    decode("desktop", { trigger: "realtime_audio.per_participant" }),
  ).toThrow();
});
test("interleaved PCM stays attributed and flushes once", () => {
  const result = [];
  const audio = bufferSpeech((...args) => result.push(args));
  for (const who of ["Ana", "Jo", "Ana"])
    audio.push({ who, pcm: Buffer.alloc(16000), at: 17 });
  audio.end();
  audio.end();
  expect(result.length).toBe(2);
  expect(result[0][2].readUInt32LE(40)).toBe(32000);
  expect(result[1][0]).toBe("Jo");
});
test("desktop and web share block labels and normalized positions", () => {
  const initial = boardChange([], { label: "Payments" });
  expect(initial).toEqual([{ label: "Payments", x: 5, y: 16 }]);
  expect(boardChange(initial, { label: "Orders" })[1]).toEqual({
    label: "Orders",
    x: 38,
    y: 16,
  });
  const moved = boardChange(initial, { index: 0, x: 72, y: 30 });
  expect(moved[0]).toEqual({ label: "Payments", x: 72, y: 30 });
  expect(initial[0].x).not.toBe(72);
  expect(() => boardChange(initial, { index: 0, x: 100, y: 30 })).toThrow();
});
