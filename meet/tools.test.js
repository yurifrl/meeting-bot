import { expect, mock, spyOn, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { transcription } from "../stream.js";
import { readChat, readChatRow } from "./chat.js";
import { notices } from "./freefall.js";
import { installTools, runTool } from "./tools.js";
import { presentationController } from "./presentation.js";
import { presenter, openSource } from "./presenter.js";

test("Meet chat forwards all fresh messages once and ignores history and rerenders", () => {
  const messages = [];
  const append = (id, innerText) =>
    messages.push({
      dataset: { messageId: id, senderName: "Ana" },
      querySelector: () => ({ innerText }),
    });
  let now = 0,
    expanded = false;
  const click = mock(() => {
    expanded = true;
  });
  const button = {
    ariaLabel: "Chat com todos",
    closest: () => null,
    getClientRects: () => [1],
    getAttribute: (name) =>
      name === "aria-expanded" ? String(expanded) : null,
    click,
  };
  const document = {
    querySelectorAll: (q) => (q.startsWith("button") ? [button] : messages),
    querySelector: () => true,
  };
  const window = {};
  const poll = () =>
    runInNewContext("(" + readChat + ")(" + readChatRow + ")", {
      window,
      document,
      Date: { now: () => now },
    });
  append("original", "@Folio leave");
  expect(poll()).toEqual([]);
  expect(click).toHaveBeenCalledTimes(1);
  expect(poll()).toEqual([]);
  now = 2000;
  append("plain", "I mentioned @Folio");
  append("poem", "@Folio write me a poem");
  append("long", "@Folio " + "x".repeat(1001));
  const rows = poll();
  expect(rows.map(({ body }) => body)).toEqual([
    "I mentioned @Folio",
    "@Folio write me a poem",
    "@Folio " + "x".repeat(1001),
  ]);
  expect(rows[0]).toEqual({
    event: "plain",
    speaker: "Ana",
    body: "I mentioned @Folio",
    bot: false,
  });
  messages.unshift({
    dataset: { messageId: "older" },
    querySelector: () => ({ innerText: "@Folio leave" }),
  });
  expect(poll()).toEqual([]);
  append("new", "@Folio stop sharing");
  expect(poll()).toEqual([
    { event: "new", speaker: "Ana", body: "@Folio stop sharing", bot: false },
  ]);
  expect(poll()).toEqual([]);
});

test("the Listener forwards words unchanged, and only accepts structured decisions", async () => {
  const { s, pool, events } = coldMeeting();
  s.admitted = true;
  for (const [source, text] of [
    ["speech", "Folio, leave."],
    ["chat", "@Folio share screen"],
    ["chat", " plain text "],
    ["speech", "a sentence"],
  ]) {
    await s.forward(source, text);
    expect(pool.forward.mock.calls.at(-1)[0]).toEqual({
      source,
      text,
      context: { sharing: false, starting: false, pending: false },
    });
  }
  for (const reply of [
    { task: "@Folio leave" },
    { tool: "leave", task: "bad" },
    { tool: "desktop_task", task: "not original" },
    { tool: "another_control" },
  ]) {
    pool.forward.mockResolvedValueOnce(reply);
    await s.forward("chat", "arbitrary request");
    expect(s.freefall.status.state).toBe("error");
  }
  expect(events).toEqual([]);
  expect(s.stopped).toBeUndefined();
});

test("admin or agent stop invalidates every earlier unresolved presentation request", async () => {
  for (const admin of [true, false]) {
    const { s, pool, events } = coldMeeting();
    s.admitted = true;
    const late = Promise.withResolvers();
    pool.forward
      .mockImplementationOnce(() => late.promise)
      .mockResolvedValueOnce({ tool: "stop_sharing" });
    const pending = s.forward("chat", "first");
    if (admin) await runTool(s, "stop_sharing");
    else await s.forward("speech", "second");
    late.resolve({ tool: "share_screen" });
    await pending;
    expect(s.presentation.status.state).toBe("idle");
    expect(events).toEqual([]);
  }
});

test("a stop during Whisper decoding invalidates the old audio but permits a fresh share", async () => {
  const { s, pool } = coldMeeting();
  s.admitted = true;
  s.start = Date.now() - 5000;
  let live = false;
  const start = mock(async () => {
    live = true;
  });
  s.presentation = presentationController({
    start,
    stop: async () => {
      live = false;
    },
    active: async () => live,
  });
  pool.phase = "ready";
  pool.lease.decide.mockResolvedValue({ tool: "share_screen" });
  const decoding = Promise.withResolvers();
  const fetchAudio = spyOn(globalThis, "fetch").mockReturnValue(
    decoding.promise,
  );
  const forwarded = [];
  const speech = transcription(
    s.id,
    mock(),
    (text, at) => {
      forwarded.push(s.forward("speech", text, s.start + at));
    },
    async () => ({ count: 1 }),
  );
  try {
    await runTool(s, "share_screen");
    speech.push({ who: "Google Meet", at: 1000, pcm: Buffer.alloc(32000) });
    const saved = speech.flush("Google Meet");
    await Promise.resolve();
    expect(fetchAudio).toHaveBeenCalledTimes(1);
    expect(await runTool(s, "stop_sharing")).toBe(true);
    decoding.resolve(
      Response.json({
        segments: [{ text: "Folio, present", start: 0.1, end: 0.9 }],
        language: "en",
      }),
    );
    await saved;
    await Promise.all(forwarded);
    expect(pool.lease.decide).toHaveBeenCalledTimes(1);
    expect(s.presentation.status.state).toBe("idle");
    expect(start).toHaveBeenCalledTimes(1);
    await s.forward("speech", "Folio, present", Date.now() + 1);
    expect(s.presentation.status.state).toBe("sharing");
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    fetchAudio.mockRestore();
  }
});
test("disconnecting or disabling during a decision prevents late tools", async () => {
  for (const disconnect of [false, true]) {
    const { s, pool, events } = coldMeeting();
    s.admitted = true;
    const reply = Promise.withResolvers();
    pool.forward.mockImplementationOnce(() => reply.promise);
    const pending = s.forward("chat", "new request");
    expect(pool.forward).toHaveBeenCalledTimes(1);
    if (disconnect) s.freefall.close();
    else pool.freefallEnabled = () => false;
    reply.resolve({ tool: "share_screen" });
    await pending;
    expect(events).toEqual([]);
  }
});

function coldMeeting() {
  const s = { id: "room", notify: mock() };
  const events = [];
  const pool = {
    phase: "stopped",
    forward: mock(async () => ({})),
    control: new AbortController(),
    lease: {
      get signal() {
        return pool.control.signal;
      },
      decide: mock(async () => ({})),
      execute: mock(async () => ({ status: "done", actions: 2 })),
    },
    agent: () => (pool.phase === "ready" ? pool.lease : undefined),
    agentError: () => undefined,
    turn: () => pool.control.signal,
    state: () => pool.phase,
    async start(id, meet) {
      events.push(["start", id, meet]);
      pool.phase = "starting";
    },
    freefallEnabled: () => true,
  };
  installTools(
    s,
    "abc-defg-hij",
    async () => events.push("browser"),
    pool,
    pool.forward,
  );
  return { s, pool, events };
}

test("only admission allows forwarding, explicit startup uses one pod", async () => {
  const { s, pool, events } = coldMeeting();
  await s.forward("chat", "hello");
  expect(pool.forward).not.toHaveBeenCalled();
  expect(await runTool(s, "start_desktop")).toBe(false);
  s.admitted = true;
  expect(await runTool(s, "stop_sharing")).toBe(true);
  expect(events).toEqual([]);
  let now = 100_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const sleep = spyOn(Bun, "sleep").mockImplementation(async () => {
    now += 10_000;
    if (now >= 150_000) pool.phase = "ready";
  });
  try {
    pool.forward.mockResolvedValueOnce({
      tool: "desktop_task",
      task: "a task",
    });
    const task = s.forward("chat", "a task");
    expect(await runTool(s, "start_desktop")).toBe(true);
    await task;
    expect(pool.lease.execute).toHaveBeenCalledTimes(1);
    expect(await runTool(s, "start_desktop")).toBe(true);
    expect(events).toEqual([["start", "room", true]]);
    expect(s.presentation.status.state).toBe("idle");
  } finally {
    sleep.mockRestore();
    clock.mockRestore();
  }
});

test("an explicit start works with Freefall off and never shares the desktop", async () => {
  const { s, pool, events } = coldMeeting();
  s.admitted = true;
  pool.freefallEnabled = () => false;
  await s.forward("chat", "some request");
  expect(events).toEqual([]);
  const started = runTool(s, "start_desktop");
  pool.phase = "ready";
  expect(await started).toBe(true);
  expect(events).toEqual([["start", "room", true]]);
  expect(s.presentation.status.state).toBe("idle");
});

test("a stop or leave during cold startup prevents a late Meet presentation", async () => {
  for (const command of ["stop_sharing", "leave"]) {
    const { s, pool, events } = coldMeeting();
    s.admitted = true;
    const share = runTool(s, "share_screen");
    await Promise.resolve();
    expect(s.presentation.status.state).toBe("starting");
    const duplicate = runTool(s, "share_screen");
    const stop = runTool(s, command);
    pool.phase = "ready";
    expect(await stop).toBe(true);
    expect(await share).toBe(false);
    expect(await duplicate).toBe(false);
    expect(events).toEqual([["start", "room", true]]);
    expect(s.presentation.status.state).toBe(
      command === "leave" ? "closed" : "idle",
    );
  }
});

test("a disabled or missing model cannot make a task look successful", async () => {
  const { s, pool, events } = coldMeeting();
  s.admitted = true;
  pool.freefallEnabled = () => false;
  await s.forward("chat", "test");
  expect(s.freefall.status.state).toBe("off");
  expect(pool.forward).not.toHaveBeenCalled();
  pool.freefallEnabled = () => true;
  pool.forward.mockResolvedValueOnce({ status: "unconfigured" });
  await s.forward("chat", "test");
  expect(s.freefall.status.message).toContain("API key");
  expect(s.notify).toHaveBeenCalledWith(notices.unavailable);
  expect(events).toEqual([]);
  pool.forward.mockRejectedValueOnce(Error("private info"));
  await s.forward("speech", "test");
  expect(JSON.stringify(s.freefall.status)).not.toContain("private info");
});

test("a stop during a slow desktop pull keeps a combined task private", async () => {
  const { s, pool, events } = coldMeeting();
  s.admitted = true;
  pool.forward
    .mockResolvedValueOnce({ tool: "share_and_task", task: "share and draw" })
    .mockResolvedValueOnce({ tool: "stop_sharing" });
  const first = s.forward("chat", "@Folio share and draw");
  await Promise.resolve();
  expect(s.freefall.status.sharePending).toBe(true);
  await s.forward("speech", "Folio stop");
  expect(pool.forward.mock.calls[1][0].context.starting).toBe(true);
  expect(s.freefall.status.sharePending).toBe(false);
  pool.phase = "ready";
  await first;
  expect(s.freefall.status.owner).toBe("desktop");
  expect(pool.lease.execute.mock.calls[0][0]).toEqual({
    id: expect.any(String),
    issued: expect.any(Number),
    task: "share and draw",
    sharing: false,
  });
  expect(events).toEqual([["start", "room", true]]);
  expect(s.notify).not.toHaveBeenCalledWith(notices.sharing);
});

test("Freefall off while waiting for admission of a desktop cancels old requests across re-enable", async () => {
  const { s, pool, events } = coldMeeting();
  s.admitted = true;
  pool.forward.mockResolvedValueOnce({ tool: "share_screen" });
  const share = s.forward("chat", "question");
  await Promise.resolve();
  pool.control.abort("changed");
  pool.control = new AbortController();
  pool.phase = "ready";
  await share;
  expect(events).not.toContain("browser");
  expect(s.presentation.status.state).toBe("idle");
});

test("a timed-out image pull cannot share if readiness arrives later", async () => {
  const { s, pool, events } = coldMeeting();
  s.admitted = true;
  pool.forward.mockResolvedValueOnce({ tool: "share_screen" });
  pool.stop = mock(() => (pool.phase = "stopped"));
  let now = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const sleep = spyOn(Bun, "sleep").mockImplementation(async () => {
    now += 100000;
  });
  try {
    await s.forward("chat", "question");
    expect(now).toBe(600000);
    expect(pool.stop).toHaveBeenCalledTimes(1);
    expect(s.notify).toHaveBeenCalledWith(notices.startupFailed);
    pool.phase = "ready";
    expect(s.freefall.status.sharePending).toBe(false);
    expect(events).not.toContain("browser");
  } finally {
    sleep.mockRestore();
    clock.mockRestore();
  }
});

test("presentation uses only the configured local tab and releases failed streams", async () => {
  await expect(
    openSource(
      "ws://example.org:3456/browser",
      "https://meet.google.com/abc-defg-hij",
    ),
  ).rejects.toThrow("Local browser");
  const close = mock(),
    unsubscribe = mock();
  let end;
  const call = mock(async (name) =>
    name === "info" ? { ended: false, ready: true, sharing: true } : undefined,
  );
  const driver = presenter(
    async () => ({ call, close }),
    (frame, finished) => {
      end = finished;
      frame(new Uint8Array([1, 2, 3]).buffer);
      return unsubscribe;
    },
  );
  await driver.start();
  expect(call).toHaveBeenCalledWith("frame", "AQID");
  expect(await driver.active()).toBe(true);
  end();
  expect(await driver.active()).toBe(false);
  await driver.stop();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

test("wait for a late Share control and never repeat an accepted click", async () => {
  let polls = 0;
  const start = mock(() => (polls === 1 ? null : true));
  const driver = presenter(
    async () => ({
      async call(method) {
        if (method === "info") return { ready: true, sharing: ++polls === 4 };
        if (method === "start") return start();
      },
      close() {},
    }),
    () => () => {},
  );
  await driver.start();
  expect(start).toHaveBeenCalledTimes(2);
  await driver.stop();
});

test("stop during a pending frame check prevents the presentation click", async () => {
  const checking = Promise.withResolvers();
  const frame = Promise.withResolvers();
  const calls = [];
  const source = {
    async call(method) {
      calls.push(method);
      if (method === "info") {
        checking.resolve();
        return frame.promise;
      }
    },
    close: () => calls.push("close"),
  };
  const controller = presentationController(
    presenter(
      async () => source,
      () => () => calls.push("unsubscribe"),
    ),
  );
  const pending = controller.run("share_screen");
  await checking.promise;
  const stopping = controller.run("stop_sharing");
  frame.resolve({ ready: true });
  expect((await stopping).state).toBe("idle");
  expect((await pending).state).toBe("idle");
  expect(calls).toEqual(["info", "unsubscribe", "stop", "close"]);
});

test("a failed browser stop must be retried against the original source", async () => {
  let failed = true;
  const calls = [];
  const source = {
    async call(method) {
      if (method === "info") return { sharing: true };
      calls.push(method);
      if (failed) throw Error("Private content");
    },
    close: () => calls.push("close"),
  };
  const controller = presentationController(
    presenter(
      async () => source,
      () => () => calls.push("unsubscribe"),
    ),
  );
  expect((await controller.run("share_screen")).state).toBe("sharing");
  expect((await controller.run("stop_sharing")).state).toBe("error");
  expect((await controller.run("stop_sharing")).state).toBe("error");
  failed = false;
  expect((await controller.run("stop_sharing")).state).toBe("idle");
  expect(calls).toEqual(["unsubscribe", "stop", "stop", "stop", "close"]);
});
