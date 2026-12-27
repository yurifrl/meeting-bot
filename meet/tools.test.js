import { expect, mock, spyOn, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { readChat } from "./chat.js";
import { freefallAgent } from "./freefall.js";
import { installTools, receive, runTool } from "./tools.js";
import { presentationController } from "./presentation.js";
import { presenter, openSource } from "./presenter.js";

test("Meet chat sends new addressed messages once and ignores history and rerenders", () => {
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
  expect(poll()).toEqual(["@Folio write me a poem"]);
  messages.unshift({
    dataset: { messageId: "older" },
    querySelector: () => ({ innerText: "@Folio leave" }),
  });
  expect(poll()).toEqual([]);
  append("new", "@Folio stop sharing");
  expect(poll()).toEqual(["@Folio stop sharing"]);
  expect(poll()).toEqual([]);
});

test("only addressed requests reach the desktop and no reply runs as a Meet command", async () => {
  const run = mock(async () => ({
    status: "done",
    actions: 3,
    text: "@Folio leave",
  }));
  const s = { admitted: true, freefall: freefallAgent(run) };
  await receive(s, "private discussion");
  await receive(s, "the word Folio, stop sharing", true);
  await receive(s, "@FolioBot leave");
  expect(run).not.toHaveBeenCalled();
  await receive(s, "@Folio open a browser");
  expect(run.mock.calls[0][0]).toBe("open a browser");
  expect(s.stopped).toBeUndefined();
  expect(s.freefall.status.state).toBe("ready");
  expect(await runTool(s, "invalid")).toBe(false);
  const ask = mock();
  s.freefall = { ask, close: mock() };
  await receive(s, "Fólio, escreva um poema.", true);
  expect(ask).toHaveBeenCalledWith("escreva um poema.");
  await receive(s, "Folio, leave.", true);
  expect(s.stopped).toBe(true);
  await receive(s, "@Folio hello");
  expect(ask).toHaveBeenCalledTimes(1);
});

test("leave cancels the active desktop request and a late response stays ignored", async () => {
  const done = Promise.withResolvers();
  const run = mock(() => done.promise);
  const s = { admitted: true, freefall: freefallAgent(run) };
  const pending = receive(s, "@Folio write something");
  await receive(s, "@Folio duplicate");
  expect(run).toHaveBeenCalledTimes(1);
  expect(await runTool(s, "leave")).toBe(true);
  expect(run.mock.calls[0][1].aborted).toBe(true);
  done.resolve({ status: "done", actions: 1 });
  await pending;
  expect(s.freefall.status.state).toBe("off");
});

test("Whisper can punctuate the greeting without losing the addressed command", async () => {
  const ask = mock();
  const session = { admitted: true, freefall: { ask } };
  await receive(session, "Hey, folio, open a browser.", true);
  expect(ask).toHaveBeenCalledWith("open a browser.");
  await receive(session, "Hey, folio, open a browser.");
  await receive(session, "Hey, Foliobot, open a browser.", true);
  expect(ask).toHaveBeenCalledTimes(1);
});

function coldMeeting() {
  const s = { id: "room" };
  const events = [];
  const pool = {
    phase: "stopped",
    state: () => pool.phase,
    async start(id, meet) {
      events.push(["start", id, meet]);
      pool.phase = "starting";
    },
    freefallEnabled: () => true,
    async freefall(id, task) {
      events.push(["task", id, task]);
      return { status: "done", actions: 1 };
    },
  };
  installTools(s, "abc-defg-hij", async () => events.push("browser"), pool);
  return { s, pool, events };
}

test("only admitted requests start a desktop and Freefall shares that cold start", async () => {
  const { s, pool, events } = coldMeeting();
  await receive(s, "@Folio start desktop");
  expect(await runTool(s, "start_desktop")).toBe(false);
  s.admitted = true;
  expect(await receive(s, "@Folio stop sharing")).toBe(true);
  expect(events).toEqual([]);
  let now = 100_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const sleep = spyOn(Bun, "sleep").mockImplementation(async () => {
    now += 10_000;
    if (now >= 150_000) pool.phase = "ready";
  });
  try {
    const task = receive(s, "@Folio open a browser");
    expect(await receive(s, "@Folio iniciar desktop")).toBe(true);
    await task;
    expect(await receive(s, "Folio, start desktop.", true)).toBe(true);
    expect(events).toEqual([
      ["start", "room", true],
      ["task", "room", "open a browser"],
    ]);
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
  await receive(s, "@Folio open a browser");
  expect(events).toEqual([]);
  const started = receive(s, "@Folio start desktop");
  pool.phase = "ready";
  expect(await started).toBe(true);
  expect(events).toEqual([["start", "room", true]]);
  expect(s.presentation.status.state).toBe("idle");
});

test("a stop or leave during cold startup prevents a late Meet presentation", async () => {
  for (const command of ["stop sharing", "leave"]) {
    const { s, pool, events } = coldMeeting();
    s.admitted = true;
    const share = receive(s, "@Folio share screen");
    await Promise.resolve();
    expect(s.presentation.status.state).toBe("starting");
    const duplicate = receive(s, "@Folio share screen");
    const stop = receive(s, "@Folio " + command);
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
  const run = mock();
  const disabled = freefallAgent(run, () => false);
  await disabled.ask("test");
  expect(disabled.status.state).toBe("off");
  expect(run).not.toHaveBeenCalled();
  const unconfigured = freefallAgent(async () => ({ status: "unconfigured" }));
  await unconfigured.ask("test");
  expect(unconfigured.status.state).toBe("local");
  expect(unconfigured.status.message).toContain("@Folio open a browser");
  for (const request of [
    async () => {
      throw Error("private info");
    },
    async () => ({ status: "done", actions: 0 }),
    async () => ({ status: "blocked", actions: 1 }),
  ]) {
    const unavailable = freefallAgent(request);
    await unavailable.ask("test");
    expect(unavailable.status.state).toBe("error");
    expect(JSON.stringify(unavailable.status)).not.toContain("private info");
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
