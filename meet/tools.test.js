import { expect, mock, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { readChat } from "./chat.js";
import { freefallAgent } from "./freefall.js";
import { receive, runTool } from "./tools.js";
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
