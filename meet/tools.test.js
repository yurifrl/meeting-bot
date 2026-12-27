import { expect, mock, spyOn, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { transcription } from "../stream.js";
import { readChat } from "./chat.js";
import { desktopBridge } from "./freefall.js";
import { installTools, runTool } from "./tools.js";
import { presentationController } from "./presentation.js";
import { presenter, openSource } from "./presenter.js";

test("Meet chat forwards all fresh messages once and ignores history and rerenders", () => {
  const messages = [];
  const append = (id, innerText) =>
    messages.push({
      dataset: { messageId: id },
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
    getAttribute: () => String(expanded),
    click,
  };
  const document = {
    querySelectorAll: (q) => (q.startsWith("button") ? [button] : messages),
    querySelector: () => true,
  };
  const window = {};
  const poll = () =>
    runInNewContext("(" + readChat + ")()", {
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
  expect(poll()).toEqual([
    "I mentioned @Folio",
    "@Folio write me a poem",
    "@Folio " + "x".repeat(1001),
  ]);
  messages.unshift({
    dataset: { messageId: "older" },
    querySelector: () => ({ innerText: "@Folio leave" }),
  });
  expect(poll()).toEqual([]);
  append("new", "@Folio stop sharing");
  expect(poll()).toEqual(["@Folio stop sharing"]);
  expect(poll()).toEqual([]);
});

test("the Listener never interprets participant language or runs desktop instructions", async () => {
  const send = mock(async () => ({}));
  const tool = mock(async () => true);
  const bridge = desktopBridge(() => true, send, tool);
  for (const [source, text] of [
    ["speech", "Folio, leave."],
    ["chat", "@Folio share screen"],
    ["chat", " plain text "],
    ["speech", "a sentence"],
  ]) {
    await bridge.forward(source, text);
    expect(send.mock.calls.at(-1).slice(0, 2)).toEqual([source, text]);
  }
  send.mockResolvedValueOnce({ task: "@Folio leave" });
  await bridge.forward("chat", "arbitrary request");
  expect(tool).not.toHaveBeenCalled();
  send.mockResolvedValueOnce({ tool: "stop_sharing" });
  await bridge.forward("speech", "arbitrary");
  expect(tool.mock.calls).toEqual([["stop_sharing", undefined, undefined]]);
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
  pool.forward.mockResolvedValue({ tool: "share_screen" });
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
    expect(pool.forward).toHaveBeenCalledTimes(1);
    expect(s.presentation.status.state).toBe("idle");
    expect(start).toHaveBeenCalledTimes(1);
    await s.forward("speech", "Folio, present", Date.now() + 1);
    expect(s.presentation.status.state).toBe("sharing");
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    fetchAudio.mockRestore();
  }
});
test("independent desktop decisions cannot suppress leave or stop", async () => {
  for (const name of ["leave", "stop_sharing"]) {
    const first = Promise.withResolvers();
    const send = mock(async () => ({
      tool: "start_desktop",
    })).mockImplementationOnce(() => first.promise);
    const tool = mock(async () => true);
    const bridge = desktopBridge(() => true, send, tool);
    const pending = bridge.forward("speech", "one");
    await bridge.forward("chat", "two");
    first.resolve({ tool: name });
    await pending;
    expect(tool.mock.calls.map((call) => call[0])).toEqual([
      "start_desktop",
      name,
    ]);
  }
});

test("disconnecting or disabling during a desktop decision prevents late tools", async () => {
  for (const disconnect of [false, true]) {
    let enabled = true;
    const reply = Promise.withResolvers();
    const send = mock(() => reply.promise);
    const tool = mock(async () => true);
    const bridge = desktopBridge(() => enabled, send, tool);
    const pending = bridge.forward("chat", "new request");
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    if (disconnect) bridge.close();
    else enabled = false;
    reply.resolve({ tool: "share_screen" });
    await pending;
    expect(tool).not.toHaveBeenCalled();
  }
});

test("a leave call can interrupt a working desktop without waiting for task completion", async () => {
  const done = Promise.withResolvers();
  const send = mock(async () => ({ tool: "leave" })).mockImplementationOnce(
    () => done.promise,
  );
  const s = { admitted: true };
  s.freefall = desktopBridge(
    () => true,
    send,
    (name) => runTool(s, name),
  );
  const pending = s.freefall.forward("chat", "one");
  await s.freefall.forward("chat", "two");
  expect(s.stopped).toBe(true);
  expect(send.mock.calls[0][2].aborted).toBe(true);
  done.resolve({ status: "done", actions: 3 });
  await pending;
  expect(s.freefall.status.state).toBe("off");
});

function coldMeeting() {
  const s = { id: "room" };
  const events = [];
  const pool = {
    phase: "stopped",
    forward: mock(async () => ({ status: "done", actions: 2 })),
    state: () => pool.phase,
    async start(id, meet) {
      events.push(["start", id, meet]);
      pool.phase = "starting";
    },
    freefallEnabled: () => true,
  };
  installTools(s, "abc-defg-hij", async () => events.push("browser"), pool);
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
    const task = s.forward("chat", "a task");
    expect(await runTool(s, "start_desktop")).toBe(true);
    await task;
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

test("Freefall reports missing keys, disabled tools and unverified tasks", async () => {
  const send = mock();
  const disabled = desktopBridge(() => false, send, mock());
  await disabled.forward("chat", "test");
  expect(disabled.status.state).toBe("off");
  expect(send).not.toHaveBeenCalled();
  const ready = desktopBridge(() => true, send, mock());
  send.mockResolvedValueOnce({ status: "unconfigured" });
  await ready.forward("chat", "test");
  expect(ready.status.message).toContain("API key");
  for (const reply of [
    { status: "done", actions: 0 },
    { status: "blocked", actions: 1 },
  ]) {
    send.mockResolvedValueOnce(reply);
    await ready.forward("speech", "test");
    expect(ready.status.state).toBe("error");
  }
  send.mockRejectedValueOnce(Error("private info"));
  await ready.forward("speech", "test");
  expect(JSON.stringify(ready.status)).not.toContain("private info");
});
test("the Freefall off switch cancels a pending agent presentation", async () => {
  const { s, pool, events } = coldMeeting();
  s.admitted = true;
  const cancel = new AbortController();
  pool.forward.mockResolvedValueOnce({
    tool: "share_screen",
    cancel: cancel.signal,
  });
  const share = s.forward("chat", "question");
  await Promise.resolve();
  await Promise.resolve();
  cancel.abort();
  pool.phase = "ready";
  await share;
  await s.presentation.refresh();
  expect(events).not.toContain("browser");
  expect(s.presentation.status.state).toBe("idle");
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
