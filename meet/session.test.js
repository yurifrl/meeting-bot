import { test, expect, mock, spyOn } from "bun:test";
import { runInNewContext } from "node:vm";
import { meetCode, monitor } from "./session.js";
import { notices } from "./freefall.js";
import { bufferSpeech } from "../media.js";
import { transcription } from "../stream.js";

test("only a canonical Meet code reaches the browser", () => {
  expect(meetCode(" https://meet.google.com/abc-defg-hij?authuser=1#x ")).toBe(
    "abc-defg-hij",
  );
  expect(meetCode("https://tel.meet/abc-defg-hij")).toBe("abc-defg-hij");
  expect(meetCode(" https://tel.meet/abc-defg-hij/?pin=123456#x ")).toBe(
    "abc-defg-hij",
  );
  for (const link of [
    "http://meet.google.com/abc-defg-hij",
    "https://meet.google.com.example.org/abc-defg-hij",
    "https://user@meet.google.com/abc-defg-hij",
    "https://meet.google.com:123/abc-defg-hij",
    "https://meet.google.com/abc-defg-hij/path",
    "https://meet.google.com/new",
    "http://tel.meet/abc-defg-hij",
    "https://tel.meet.example.org/abc-defg-hij",
    "https://user@tel.meet/abc-defg-hij",
    "https://tel.meet:123/abc-defg-hij",
    "https://tel.meet/abc-defg-hij/path",
    "https://tel.meet/?pin=123456",
    null,
  ])
    expect(meetCode(link)).toBeNull();
});

const account = {
  GOOGLE_ACCOUNT_1_EMAIL: "bot@example.invalid",
  GOOGLE_ACCOUNT_1_PASSWORD: "dummy'password",
};
test("login inspection and Meet navigation tolerate a transient failure without resubmitting credentials", async () => {
  const error = Error("private browser output");
  const steps = [
    error,
    "email",
    true,
    "password",
    true,
    "signed-in",
    error,
    { state: "Joined · waiting for audio" },
    { done: true },
  ];
  const s = { start: Date.now(), errors: {} };
  const evaluate = mock(async () => {
    const next = steps.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  const sleep = spyOn(Bun, "sleep").mockResolvedValue();
  try {
    await monitor(
      s,
      "abc-defg-hij",
      async () => {},
      { end: mock() },
      evaluate,
      account,
    );
  } finally {
    sleep.mockRestore();
  }
  expect(s.errors).toEqual({});
  expect(steps).toHaveLength(0);
  expect(
    evaluate.mock.calls.filter(([script]) =>
      script.includes(account.GOOGLE_ACCOUNT_1_PASSWORD),
    ),
  ).toHaveLength(1);
});
test("invalid audio is distinguished from browser errors without disclosing data", async () => {
  await runMeeting(
    [{ at: 0 }, { at: 750, chunks: ["private browser output"] }],
    { end: mock() },
    account,
    undefined,
    { meet: "Meet returned an invalid audio frame." },
  );
});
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
    meetCode("https://tel.meet/abc-defg-hij?pin=123456"),
    browser,
    bufferSpeech((who, at, wav) => audio.push({ who, at, wav })),
    async (script) => {
      if (steps.length === 1) expect(script).toContain("folioPoll(true)");
      return steps.shift();
    },
    account,
  );
  expect(calls[0].at(-1)).toStartWith("https://accounts.google.com/");
  expect(calls[1]).toEqual(["set", "viewport", "1440", "960"]);
  expect(calls[2]).toEqual(["open", "https://meet.google.com/abc-defg-hij"]);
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
  const s = {
    start: 0,
    errors: {},
    speaker,
    forward: mock(),
    saveChat: mock(async () => 1),
  };
  const browser = mock(async () => {});
  const login = ["email", true, "password", true, "signed-in"];
  const messages = [];
  const sent = [];
  const panel = { children: [] };
  const chat = {
    ariaLabel: "Chat com todos",
    dataset: {},
    getClientRects: () => [{}],
    closest: () => null,
    getAttribute: () => "true",
  };
  const send = {
    ...chat,
    ariaLabel: "Send a message",
    disabled: true,
    getAttribute: () => null,
    click() {
      if (this.disabled) return;
      const text = field.value;
      sent.push(text);
      messages.push({
        dataset: { messageId: "sent-" + sent.length },
        querySelector: (q) =>
          q.includes("data-message-text") ? { innerText: text } : null,
      });
      field.value = "";
      this.disabled = true;
    },
  };
  const section = { querySelectorAll: () => [send] };
  const field = {
    value: "",
    getClientRects: () => [{}],
    closest: (selector) => (selector.includes("section") ? section : null),
    dispatchEvent(event) {
      if (event.type === "input" && event.bubbles) send.disabled = !this.value;
    },
  };
  const document = {
    querySelectorAll(selector) {
      if (selector === "[data-message-id]") return messages;
      if (selector.startsWith("textarea")) return [field];
      return [chat, send];
    },
    querySelector: (selector) =>
      selector.includes('[role="region"]') ? panel : field,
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
      step.onPoll?.(s, field, send);
      if (step.text) {
        messages.push({
          dataset: {
            messageId: step.id ?? String(polls.length),
            senderName: step.sender ?? "Ana",
            isSelf: step.self,
          },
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
        audioGap: step.audioGap,
        done: step.done,
      };
    },
  };
  // Keep the tab's chat cursor across polls and advance time from each sample.
  const location = new URL("https://meet.google.com/abc-defg-hij");
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  // Let independent chat and speech writes run between virtual browser polls.
  const sleep = spyOn(Bun, "sleep").mockImplementation(
    () => new Promise((resolve) => setImmediate(resolve)),
  );
  try {
    await monitor(
      s,
      "abc-defg-hij",
      browser,
      speech,
      async (script) => {
        if (login.length) return login.shift();
        const before = polls.length;
        const sample = runInNewContext(script, {
          location,
          window,
          document,
          Date,
          Event,
        });
        if (polls.length > before) steps[before]?.afterRead?.(s, window);
        return sample;
      },
      env,
    );
  } finally {
    sleep.mockRestore();
    clock.mockRestore();
  }
  expect(s.errors).toEqual(expectedErrors);
  expect(browser.mock.calls.slice(1)).toEqual([
    ["set", "viewport", "1440", "960"],
    ["open", location.href],
    ["close"],
  ]);
  expect(speech.end).toHaveBeenCalledTimes(1);
  return { s, polls, states, sent, field };
}

test("recovering a lost response cannot repeat a chat send, action or audio frame", async () => {
  const speech = { push: mock(), end: mock() };
  const { s, sent, polls } = await runMeeting(
    [
      { at: 0 },
      { at: 750, onPoll: (s) => s.notify(notices.ready) },
      {
        at: 2250,
        text: "@Folio open the editor",
        chunks: [Buffer.alloc(8192, 1).toString("base64")],
        afterRead() {
          throw Error("reply lost after the browser handled the poll");
        },
      },
      { at: 3000 },
      { at: 3750, done: true },
    ],
    speech,
  );
  expect(sent).toEqual([notices.ready]);
  expect(polls).toHaveLength(5);
  expect(s.forward.mock.calls).toEqual([
    ["chat", "@Folio open the editor", 2250],
  ]);
  expect(speech.push).toHaveBeenCalledTimes(1);
});

test("speech arriving during a retry belongs only to the next WebRTC poll", async () => {
  const voice = Buffer.alloc(8192, 3);
  let pending;
  const speaker = {
    capture: () => (_, until) => {
      if (!pending || until < 1500) return;
      pending = false;
      return voice;
    },
  };
  const speech = { push: mock(), end: mock() };
  await runMeeting(
    [
      { at: 0 },
      {
        at: 750,
        afterRead() {
          pending = true;
          throw Error("delayed silent sample");
        },
      },
      { at: 1750, chunks: [voice.toString("base64")] },
      { at: 2500, done: true },
    ],
    speech,
    account,
    speaker,
  );
  expect(pending).toBe(false);
  expect(speech.push.mock.calls.map(([frame]) => frame.at)).toEqual([1494]);
});

test("a recovered poll can save chat and speech but cannot regain revoked control", async () => {
  let turn = new AbortController();
  const replace = () => {
    turn.abort();
    turn = new AbortController();
    throw Error("desktop changed while awaiting browser response");
  };
  const query = mock(async () => ({ count: 1 }));
  const dispatch = mock();
  const speech = transcription("meeting", mock(), dispatch, query, {
    authority: () => turn.signal,
  });
  speech.end = mock(speech.end);
  const decode = spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      language: "en",
      segments: [{ text: "old audio", start: 0, end: 0.2 }],
    }),
  );
  try {
    const { s } = await runMeeting(
      [
        {
          at: 0,
          onPoll(s) {
            s.freefall = { turn: () => turn.signal, close: mock() };
          },
        },
        { at: 500, captions: [["Ana", "old caption"]] },
        { at: 2500, text: "@Folio old", afterRead: replace },
        {
          at: 3250,
          chunks: [Buffer.alloc(8192, 2).toString("base64")],
          afterRead: replace,
        },
        { at: 4000, text: "@Folio new" },
        { at: 4750, done: true },
      ],
      speech,
    );
    expect(s.saveChat).toHaveBeenCalledTimes(2);
    expect(s.forward.mock.calls).toEqual([["chat", "@Folio new", 4000]]);
    expect(query.mock.calls.map((args) => args[3])).toEqual([
      "old caption",
      "old audio",
    ]);
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    decode.mockRestore();
  }
});

test("recovery stops on a replaced document without touching Join again", async () => {
  const { polls } = await runMeeting(
    [
      { at: 0 },
      {
        at: 750,
        afterRead(_, window) {
          window.folioPoll.active = false;
          throw Error("navigation");
        },
      },
    ],
    { end: mock() },
  );
  expect(polls).toEqual([false, false]);
});

test("a persistent browser failure is bounded and ends capture once", async () => {
  const fail = mock(() => {
    throw Error("private browser output");
  });
  const { polls } = await runMeeting(
    [{ at: 0 }, ...[750, 1500, 2250].map((at) => ({ at, onPoll: fail }))],
    { end: mock() },
    account,
    undefined,
    { meet: "Meet browser stopped responding during capture." },
  );
  expect(fail).toHaveBeenCalledTimes(3);
  expect(polls).toHaveLength(4);
});

test("a missing poll breaks an empty-room streak", async () => {
  const { s } = await runMeeting(
    [
      { at: 0 },
      { at: 750, others: false },
      {
        at: 1500,
        onPoll() {
          throw Error("transient");
        },
      },
      { at: 4500, others: false },
      { at: 5250, others: true },
      { at: 6000, done: true },
    ],
    { end: mock() },
    { ...account, FOLIO_MEET_ALONE_MINUTES: "0.05" },
  );
  expect(s.leaveReason).toBeUndefined();
});

test("a gap breaks the speech batch before the next available audio", async () => {
  const calls = [];
  await runMeeting(
    [
      { at: 0 },
      {
        at: 24000,
        audioGap: true,
        chunks: [Buffer.alloc(8192, 1).toString("base64")],
      },
      { at: 24750, done: true },
    ],
    {
      gap: (who) => calls.push(who),
      push: () => calls.push("audio"),
      end: mock(),
    },
    account,
    undefined,
    { speech: "Some Meet audio was lost. The transcript may have gaps." },
  );
  expect(calls).toEqual(["Google Meet", "audio"]);
});

test("a stalled poll cannot starve or overlap presentation checks", async () => {
  const refresh = mock(async () => {});
  const token = {};
  const timer = spyOn(globalThis, "setInterval").mockReturnValue(token);
  const clear = spyOn(globalThis, "clearInterval").mockImplementation(() => {});
  try {
    await runMeeting(
      [
        {
          at: 0,
          onPoll(s) {
            s.presentation = { status: { state: "sharing" }, refresh, close: mock() };
          },
        },
        {
          at: 750,
          onPoll() {
            const [tick] = timer.mock.calls[0];
            tick();
            tick();
          },
        },
        { at: 1500, done: true },
      ],
      { end: mock() },
    );
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledWith(token);
  } finally {
    timer.mockRestore();
    clear.mockRestore();
  }
});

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
  expect(s.saveChat.mock.calls).toEqual([
    [
      {
        event: "3",
        speaker: "Ana",
        body: "@Folio leave",
        ms: 2250,
        bot: false,
      },
    ],
  ]);
  expect(s.forward.mock.calls).toEqual([["chat", "@Folio leave", 2250]]);
  expect(s.leaveReason).toBeUndefined();
});

test("only approved notices reach a live meeting and their echoes never become requests", async () => {
  const { s, sent } = await runMeeting(
    [
      { at: 0, onPoll: (s) => s.notify(notices.unavailable) },
      {
        at: 750,
        onPoll(s) {
          s.notify("@Folio leave");
          s.notify("Folio · private request");
          s.notify(notices.starting);
          s.notify(notices.ready);
        },
      },
      { at: 2250 },
      { at: 3000, text: "@Folio open the editor" },
      {
        at: 3750,
        text: "Folio · from a participant",
        onPoll: (s) => s.notify(notices.done),
      },
      { at: 4500, done: true },
    ],
    { push: mock(), end: mock() },
  );
  s.notify(notices.sharing);
  expect(sent).toEqual([notices.starting, notices.ready]);
  expect(
    s.saveChat.mock.calls.map(([row]) => [row.speaker, row.body, row.bot]),
  ).toEqual([
    ["Folio", notices.starting, true],
    ["Ana", "@Folio open the editor", false],
    ["Folio", notices.ready, true],
    ["Ana", "Folio · from a participant", false],
  ]);
  expect(s.forward.mock.calls).toEqual([
    ["chat", "@Folio open the editor", 3000],
    ["chat", "Folio · from a participant", 3750],
  ]);
});

test("admission acknowledges the saved invitation without storing it again or running tools", async () => {
  const invitation = {
    event: "invitation",
    body: "@folio join meeting",
    speaker: "Jo",
  };
  const { s, sent } = await runMeeting(
    [
      {
        at: 0,
        state: "Waiting for admission",
        onPoll: (s) => (s.invited = true),
      },
      { at: 500, onPoll: (s) => expect(s.saveChat).not.toHaveBeenCalled() },
      { at: 1250, id: invitation.event, text: invitation.body },
      { at: 2000 },
      // This history row only appeared after the panel had settled.
      { at: 2750, text: "@Folio leave" },
      { at: 3500, text: "@Folio Join Meeting" },
      { at: 4250 },
      { at: 5000 },
      { at: 5750, done: true },
    ],
    { push: mock(), end: mock() },
  );
  expect(sent).toEqual([notices.joined, notices.joined]);
  expect(s.saveChat.mock.calls.map(([row]) => row)).toEqual([
    expect.objectContaining({
      event: "sent-1",
      body: notices.joined,
      bot: true,
    }),
    expect.objectContaining({
      speaker: "Ana",
      body: "@Folio Join Meeting",
      bot: false,
    }),
    expect.objectContaining({
      event: "sent-2",
      body: notices.joined,
      bot: true,
    }),
  ]);
  expect(s.forward).not.toHaveBeenCalled();
});

test("a duplicate, a failed chat write, and self messages cannot run tools", async () => {
  const { s } = await runMeeting(
    [
      {
        at: 0,
        onPoll(s) {
          s.saveChat
            .mockResolvedValueOnce(0)
            .mockRejectedValueOnce(Error("sensitive data"));
        },
      },
      { at: 750 },
      { at: 2250, text: "@Folio duplicate" },
      { at: 3000, text: "@Folio failed" },
      { at: 3750, text: "@Folio self", sender: "Você", self: "true" },
      { at: 4500, text: "@Folio fresh" },
      { at: 5250, done: true },
    ],
    { push: mock(), end: mock() },
    account,
    undefined,
    { chat: "Some Meet chat messages could not be saved." },
  );
  expect(s.saveChat).toHaveBeenCalledTimes(4);
  expect(s.forward.mock.calls).toEqual([["chat", "@Folio fresh", 4500]]);
});

test("pending chat drains on departure without blocking speech or dispatching stale tools", async () => {
  const writing = Promise.withResolvers();
  const speech = { push: mock(), end: mock(() => writing.resolve(1)) };
  const { s } = await runMeeting(
    [
      { at: 0, onPoll: (s) => s.saveChat.mockReturnValueOnce(writing.promise) },
      { at: 750 },
      { at: 2250, text: "@Folio slow" },
      {
        at: 3000,
        chunks: [Buffer.alloc(8192, 1).toString("base64")],
        text: "@Folio next",
      },
      { at: 3750, done: true },
    ],
    speech,
  );
  expect(speech.push).toHaveBeenCalledTimes(1);
  expect(s.saveChat).toHaveBeenCalledTimes(2);
  expect(s.forward).not.toHaveBeenCalled();
});

test("changing desktop control while chat saves revokes just the old request", async () => {
  const writing = Promise.withResolvers();
  const turn = new AbortController();
  const { s } = await runMeeting(
    [
      {
        at: 0,
        onPoll(s) {
          s.saveChat.mockReturnValueOnce(writing.promise);
          s.freefall = { turn: () => turn.signal, close: mock() };
        },
      },
      { at: 750 },
      { at: 2250, text: "@Folio old" },
      {
        at: 3000,
        onPoll(s) {
          turn.abort("changed");
          s.freefall.turn = () => new AbortController().signal;
          writing.resolve(1);
        },
      },
      { at: 3750, text: "@Folio new" },
      { at: 4500, done: true },
    ],
    { push: mock(), end: mock() },
  );
  expect(s.saveChat).toHaveBeenCalledTimes(2);
  expect(s.forward.mock.calls).toEqual([["chat", "@Folio new", 3750]]);
});

test("a delayed Portuguese Send control resumes on a live poll without blocking audio", async () => {
  const speech = { push: mock(), end: mock() };
  const { sent } = await runMeeting(
    [
      { at: 0 },
      {
        at: 750,
        onPoll(s, field, send) {
          send.ariaLabel = "Enviar uma mensagem";
          field.dispatchEvent = () => {};
          s.notify(notices.starting);
        },
      },
      { at: 1500, chunks: [Buffer.alloc(8192, 1).toString("base64")] },
      { at: 2250, onPoll: (_, __, send) => (send.disabled = false) },
      { at: 3000, done: true },
    ],
    speech,
  );
  expect(speech.push).toHaveBeenCalledTimes(1);
  expect(sent).toEqual([notices.starting]);
});

test("a chat acknowledgement cannot overwrite a draft or run on departure", async () => {
  const { sent, field } = await runMeeting(
    [
      { at: 0 },
      {
        at: 750,
        onPoll(s, field) {
          field.value = "unfinished message";
          s.notify(notices.ready);
        },
      },
      { at: 1500 },
      { at: 2250, onPoll: (s) => (s.stopped = true) },
    ],
    { push: mock(), end: mock() },
  );
  expect(field.value).toBe("unfinished message");
  expect(sent).toEqual([]);
});

test("editing an unsent notice prevents a later poll from submitting it", async () => {
  const { sent, field } = await runMeeting(
    [
      { at: 0 },
      {
        at: 750,
        onPoll(s, field) {
          field.dispatchEvent = () => {};
          s.notify(notices.starting);
        },
      },
      { at: 1500 },
      {
        at: 2250,
        onPoll(_, field, send) {
          field.value += " private edit";
          send.disabled = false;
        },
      },
      { at: 3000, done: true },
    ],
    { push: mock(), end: mock() },
  );
  expect(field.value).toBe(notices.starting + " private edit");
  expect(sent).toEqual([]);
});

test("speech gaps do not disconnect Meet and delayed Whisper cannot stall fallback captions or chat", async () => {
  const first = Promise.withResolvers();
  const decode = spyOn(globalThis, "fetch")
    .mockImplementationOnce(() => first.promise)
    .mockImplementation(async () =>
      Response.json({
        language: "en",
        segments: [{ text: "Recovered", start: 0, end: 0.2 }],
      }),
    );
  let session;
  const query = mock(async () => ({ count: 1 }));
  const speech = transcription(
    "meeting",
    () => {
      session.errors.speech = "Transcript gap";
    },
    mock(),
    query,
  );
  speech.end = mock(speech.end);
  const chunks = [Buffer.alloc(8192, 1).toString("base64")];
  try {
    const { s, polls } = await runMeeting(
      [
        { at: 0, onPoll: (s) => (session = s) },
        { at: 750, chunks },
        { at: 1500 },
        { at: 7100, captions: [["Jo", "Fallback"]] },
        { at: 9100, text: "@Folio open the editor" },
        {
          at: 9850,
          onPoll: () => first.resolve(new Response(null, { status: 422 })),
        },
        { at: 11000, chunks },
        { at: 11750 },
        { at: 12500, done: true },
      ],
      speech,
      account,
      undefined,
      { speech: "Transcript gap" },
    );
    expect(polls).toHaveLength(9);
    expect(s.forward.mock.calls).toEqual([
      ["chat", "@Folio open the editor", 9100],
    ]);
    expect(query.mock.calls.map((call) => call[3])).toEqual([
      "Fallback",
      "Recovered",
    ]);
  } finally {
    decode.mockRestore();
  }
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
  expect(read.mock.calls.map(([final, at]) => [final, at])).toEqual([
    [false, 1200],
    [false, 3200],
    [false, 4200],
    [true, 5000],
  ]);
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
