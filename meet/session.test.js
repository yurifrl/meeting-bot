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
test("End before admission closes Chrome without transcribing lobby audio", async () => {
  const s = { start: Date.now() - 1000, errors: {} },
    calls = [],
    audio = [];
  const steps = [
    "email",
    true,
    "password",
    true,
    "signed-in",
    { done: true, chunks: [Buffer.alloc(8192, 1).toString("base64")] },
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
  expect(audio).toHaveLength(0);
  expect(s.finished).toBe(true);
});

async function runMeeting(
  steps,
  speech,
  env = account,
  speaker,
  expectedErrors = {},
) {
  const s = { start: 0, errors: {}, speaker, forward: mock() };
  const browser = mock(async () => {});
  const login = ["email", true, "password", true, "signed-in"];
  const messages = [];
  const panel = { children: [] };
  const chat = {
    ariaLabel: "Chat com todos",
    getClientRects: () => [{}],
    closest: () => null,
    getAttribute: () => "true",
  };
  const document = {
    querySelectorAll: (selector) =>
      selector === "[data-message-id]" ? messages : [chat],
    querySelector: (selector) =>
      selector.includes('[role="region"]') ? panel : null,
  };
  const polls = [];
  const states = [];
  const silence = Buffer.alloc(8192).toString("base64");
  let now = 0;
  const window = {
    folioPoll(stop) {
      polls.push(stop);
      states.push(s.state);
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
      for (const [speaker, text] of step.captions || []) {
        panel.children.push({
          closest: () => null,
          children: [
            { querySelector: () => ({ innerText: speaker }) },
            { innerText: text },
          ],
        });
      }
      return {
        state: step.state || "Joined · waiting for audio",
        otherParticipants: step.others,
        chunks: step.chunks || [silence],
        done: step.done,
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
  expect(s.errors).toEqual(expectedErrors);
  expect(browser.mock.calls.slice(1)).toEqual([
    ["open", location.href],
    ["close"],
  ]);
  expect(speech.end).toHaveBeenCalledTimes(1);
  return { s, polls, states };
}

async function mutedDeparture(steps, reason, env = account) {
  const flush = mock();
  const speech = bufferSpeech(flush);
  speech.end = mock(speech.end);
  const { s, polls } = await runMeeting(steps, speech, env);
  expect(s).toMatchObject({
    admitted: false,
    stopped: true,
    finished: true,
    leaveReason: reason,
    state: "Disconnected",
  });
  expect(polls).toEqual([...steps.map(() => false), true]);
  expect(flush).not.toHaveBeenCalled();
}

test("a chat request cannot end a call without a desktop decision", async () => {
  const { s } = await runMeeting(
    [
      { at: 0, others: true },
      { at: 750, others: true, text: "@Folio leave" },
      { at: 2250, others: true, text: "@Folio leave" },
      { at: 3000, done: true },
    ],
    { push: mock(), end: mock() },
  );
  expect(s.forward.mock.calls).toEqual([["chat", "@Folio leave", 2250]]);
  expect(s.leaveReason).toBeUndefined();
});

test("silent Meet saves only settled captions and flushes the last row on leave", async () => {
  const speech = { push: mock(), caption: mock(), end: mock() };
  const { states, s } = await runMeeting(
    [
      { at: 0 },
      { at: 500, captions: [["Ana", "First line"]], text: "history" },
      { at: 2500, text: "private chat" },
      { at: 2750, captions: [["Jo", "Last line"]], text: "@Folio leave" },
      { at: 2900, done: true },
    ],
    speech,
  );
  expect(states).toContain("Transcribing · Meet captions");
  expect(s.leaveReason).toBeUndefined();
  expect(s.forward).toHaveBeenCalledWith("chat", "@Folio leave", 2750);
  expect(speech.caption.mock.calls).toEqual([
    [{ speaker: "Ana", text: "First line", at: 2500, capturedAt: 500 }],
    [{ speaker: "Jo", text: "Last line", at: 2900, capturedAt: 2750 }],
  ]);
  expect(speech.push).not.toHaveBeenCalled();
});

test("natural departure flushes pending captions once in reading order", async () => {
  const speech = { push: mock(), caption: mock(), end: mock() };
  const { polls } = await runMeeting(
    [
      { at: 0 },
      {
        at: 500,
        captions: [
          ["Ana", "One"],
          ["Ana", "Two"],
        ],
      },
      { at: 600, done: true },
    ],
    speech,
  );
  expect(polls).toEqual([false, false, false]);
  expect(speech.caption.mock.calls).toEqual([
    [{ speaker: "Ana", text: "One", at: 599, capturedAt: 500 }],
    [{ speaker: "Ana", text: "Two", at: 600, capturedAt: 500 }],
  ]);
});

test("speaker capture starts at admission and supplies only silent WebRTC intervals", async () => {
  const speech = { push: mock(), caption: mock(), end: mock() };
  const playback = Buffer.alloc(3200, 1);
  const direct = Buffer.alloc(8192, 2);
  const final = Buffer.alloc(1600, 3);
  const read = mock()
    .mockResolvedValueOnce(Buffer.alloc(3200))
    .mockResolvedValueOnce(playback)
    .mockResolvedValueOnce(playback)
    .mockResolvedValueOnce(final);
  const started = [];
  const speaker = {
    capture: () => {
      started.push(Date.now());
      return read;
    },
  };
  const { states } = await runMeeting(
    [
      { at: 0, state: "Waiting for admission" },
      { at: 500 },
      { at: 1200, captions: [["Ana", "Overlap"]] },
      { at: 3200 },
      { at: 4200, chunks: [direct.toString("base64")] },
      { at: 5000, chunks: [], done: true },
    ],
    speech,
    account,
    speaker,
  );
  expect(started).toEqual([500]);
  expect(read.mock.calls).toEqual([[false], [false], [false], [true]]);
  expect(states).toContain("Transcribing");
  expect(speech.caption).not.toHaveBeenCalled();
  expect(speech.push.mock.calls).toEqual([
    [{ who: "Google Meet", pcm: playback, at: 3100 }],
    [{ who: "Google Meet", pcm: direct, at: 3944 }],
    [{ who: "Google Meet", pcm: final, at: 4950 }],
  ]);
});

for (const source of ["WebRTC", "speaker"]) {
  test(
    source + " flushes a speech tail before departure even if samples stop",
    async () => {
      const voice = Buffer.alloc(8192);
      voice.writeInt16LE(-33, 8190);
      const quiet = Buffer.alloc(8192);
      quiet.writeInt16LE(-32, 8190);
      const batches = [];
      const speech = bufferSpeech((who, at, wav) =>
        batches.push({ who, at, pcm: wav.subarray(44), sent: Date.now() }),
      );
      const captions = [];
      speech.caption = (line) => captions.push(line.text);
      speech.end = mock(speech.end);
      const speaker = {
        capture: () => () =>
          source === "speaker" && Date.now() === 3200 ? voice : Buffer.alloc(0),
      };
      const { states } = await runMeeting(
        [
          {
            at: 0,
            state: "Waiting for admission",
            chunks: [voice.toString("base64")],
          },
          { at: 500 },
          {
            at: 1000,
            state: "Transcribing",
            chunks: [quiet.toString("base64")],
            captions: [["Ana", "Before"]],
          },
          { at: 2900 },
          {
            at: 3200,
            chunks: source === "WebRTC" ? [voice.toString("base64")] : [],
            captions: [["Ana", "Overlap"]],
          },
          { at: 4000, chunks: [] },
          { at: 5500, chunks: [] },
          { at: 6100 },
          { at: 9700, captions: [["Ana", "After"]] },
          { at: 11700 },
          { at: 15500 },
          { at: 16000, done: true },
        ],
        speech,
        account,
        speaker,
      );
      expect(batches).toHaveLength(1);
      expect(batches[0]).toMatchObject({
        who: "Google Meet",
        at: 2944,
        pcm: voice,
      });
      expect(batches[0].sent).toBeLessThanOrEqual(5500);
      expect(captions).toEqual(["Before", "After"]);
      expect(states[3]).toBe("Joined · waiting for audio");
      expect(states[5]).toBe("Transcribing");
      expect(states[7]).toBe("Joined · waiting for audio");
      expect(states.at(-1)).toBe("Joined · waiting for audio");
    },
  );
}

test("a failed speaker leaves WebRTC working and flushes speech on departure", async () => {
  const batches = [];
  const speech = bufferSpeech((who, at, wav) => batches.push(wav.subarray(44)));
  speech.end = mock(speech.end);
  const direct = Buffer.alloc(8192, 1);
  const speaker = {
    capture(onFailure) {
      onFailure();
    },
  };
  await runMeeting(
    [{ at: 0 }, { at: 750, chunks: [direct.toString("base64")], done: true }],
    speech,
    account,
    speaker,
    { playback: "Meet speaker capture failed. Reconnect to restore it." },
  );
  expect(batches).toEqual([direct]);
});

test("captions recover after a notification tone without replaying overlapping words", async () => {
  const speech = { push: mock(), caption: mock(), end: mock() };
  const speaker = {
    capture: () => mock().mockResolvedValueOnce(Buffer.alloc(3200, 2)),
  };
  await runMeeting(
    [
      { at: 0 },
      { at: 500, captions: [["Ana", "Folio, leave."]] },
      { at: 2750 },
      { at: 7050, captions: [["Ana", "Folio, share screen."]] },
      { at: 9150, done: true },
    ],
    speech,
    account,
    speaker,
  );
  expect(speech.caption.mock.calls).toEqual([
    [
      {
        speaker: "Ana",
        text: "Folio, share screen.",
        at: 9150,
        capturedAt: 7050,
      },
    ],
  ]);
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
