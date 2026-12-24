import { test, expect } from "bun:test";
import { meetCode, monitor } from "./session.js";
import { bufferSpeech } from "../media.js";

test("only a canonical Meet code reaches the browser", () => {
  expect(meetCode(" https://meet.google.com/abc-defg-hij?authuser=1#x ")).toBe(
    "abc-defg-hij",
  );
  for (const link of [
    "http://meet.google.com/abc-defg-hij",
    "https://meet.google.com.example.org/abc-defg-hij",
    "https://user@meet.google.com/abc-defg-hij",
    "https://meet.google.com:123/abc-defg-hij",
    "https://meet.google.com/abc-defg-hij/path",
    "https://meet.google.com/new",
    null,
  ])
    expect(meetCode(link)).toBeNull();
});

const account = {
  GOOGLE_ACCOUNT_1_EMAIL: "bot@example.invalid",
  GOOGLE_ACCOUNT_1_PASSWORD: "dummy'password",
};
test("End closes Chrome and flushes the last partial speech window after login", async () => {
  const s = { start: Date.now() - 1000, errors: {} },
    calls = [],
    audio = [];
  const steps = [
    "email",
    true,
    "password",
    true,
    "signed-in",
    { done: true, chunks: [Buffer.alloc(8192).toString("base64")] },
  ];
  const browser = async (...args) => {
    calls.push(args);
    if (args[0] === "open") s.stopped = true;
  };
  await monitor(
    s,
    "abc-defg-hij",
    browser,
    bufferSpeech((who, at, wav) => audio.push({ who, at, wav })),
    async (script) => {
      if (steps.length === 1) expect(script).toContain("folioPoll(true)");
      return steps.shift();
    },
    account,
  );
  expect(calls[0].at(-1)).toStartWith("https://accounts.google.com/");
  expect(calls[1]).toEqual(["open", "https://meet.google.com/abc-defg-hij"]);
  expect(JSON.stringify(calls)).not.toContain(
    account.GOOGLE_ACCOUNT_1_PASSWORD,
  );
  expect(calls.at(-1)).toEqual(["close"]);
  expect(audio).toHaveLength(1);
  expect(audio[0].who).toBe("Google Meet");
  expect(audio[0].wav.length).toBe(8192 + 44);
  expect(s.finished).toBe(true);
});
for (const stage of [
  "blocked",
  "signed-in",
  "failed launch",
  "missing credentials",
]) {
  test("no Meet navigation on " + stage, async () => {
    const s = { errors: {} },
      calls = [];
    await monitor(
      s,
      "abc-defg-hij",
      async (cmd) => {
        calls.push(cmd);
        if (stage === "failed launch" && cmd !== "close")
          throw Error(account.GOOGLE_ACCOUNT_1_PASSWORD);
      },
      bufferSpeech(() => {}),
      async () => stage,
      stage === "missing credentials" ? {} : account,
    );
    expect(calls).toEqual(
      stage === "missing credentials" ? [] : ["--init-script", "close"],
    );
    expect(s.errors.meet).toBeTruthy();
    expect(JSON.stringify(s)).not.toContain(account.GOOGLE_ACCOUNT_1_PASSWORD);
    expect(s.finished).toBe(true);
  });
}
