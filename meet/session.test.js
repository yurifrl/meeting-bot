import { test, expect, mock, spyOn } from "bun:test";
import { runInNewContext } from "node:vm";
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

async function mutedDeparture(steps, reason, env = account) {
  const s = { start: 0, errors: {} };
  const browser = mock(async () => {});
  const flush = mock();
  const speech = bufferSpeech(flush);
  speech.end = mock(speech.end);
  const login = ["email", true, "password", true, "signed-in"];
  const messages = [];
  const chat = {
    ariaLabel: "Chat com todos",
    getClientRects: () => [{}],
    closest: () => null,
    getAttribute: () => "true",
  };
  const document = {
    querySelectorAll: (selector) =>
      selector === "[data-message-id]" ? messages : [chat],
    querySelector: () => null,
  };
  const polls = [];
  const silence = Buffer.alloc(8192).toString("base64");
  let now = 0;
  const window = {
    folioPoll(stop) {
      polls.push(stop);
      if (stop) return { done: true, chunks: [silence] };
      const step = steps[polls.length - 1];
      if (!step) throw Error("Unexpected extra poll");
      now = step.at;
      if (step.text) {
        messages.push({
          dataset: { messageId: String(polls.length) },
          querySelector: () => ({ innerText: step.text }),
        });
      }
      return {
        state: "Joined · waiting for audio",
        otherParticipants: step.others,
        chunks: [silence],
      };
    },
  };
  // Keep the tab's chat cursor across polls and advance time from each sample.
  const location = new URL("https://meet.google.com/abc-defg-hij");
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const sleep = spyOn(Bun, "sleep").mockResolvedValue();
  try {
    await monitor(
      s,
      "abc-defg-hij",
      browser,
      speech,
      async (script) =>
        login.length
          ? login.shift()
          : runInNewContext(script, { location, window, document, Date }),
      env,
    );
  } finally {
    sleep.mockRestore();
    clock.mockRestore();
  }
  expect(s).toMatchObject({
    admitted: false,
    stopped: true,
    finished: true,
    leaveReason: reason,
    state: "Disconnected",
  });
  expect(s.errors).toEqual({});
  expect(polls).toEqual([...steps.map(() => false), true]);
  expect(browser.mock.calls.slice(1)).toEqual([
    ["open", location.href],
    ["close"],
  ]);
  expect(speech.end).toHaveBeenCalledTimes(1);
  expect(flush).toHaveBeenCalledTimes(1);
  expect(flush.mock.calls[0][2].length).toBe(44 + polls.length * 8192);
}

test("a new chat leave request ends a muted call without rejoining", async () => {
  await mutedDeparture(
    [
      { at: 0, others: true },
      { at: 750, others: true, text: "@Folio leave" }, // Existing history
      { at: 2250, others: true, text: "@Folio leave" },
    ],
    "Left Meet on request",
  );
});

test("a muted call ends at the configured interval after the roster is known", async () => {
  await mutedDeparture(
    [
      { at: 0 },
      { at: 750, others: false },
      { at: 9_000 }, // Unknown roster resets the earlier interval.
      { at: 10_000, others: false },
      { at: 12_999, others: false },
      { at: 13_000, others: false },
    ],
    "Left Meet after being alone",
    { ...account, FOLIO_MEET_ALONE_MINUTES: "0.05" },
  );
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
