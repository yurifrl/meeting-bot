import { expect, mock, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { readChat } from "./chat.js";
import { freefallAgent, freefallPlanner } from "./freefall.js";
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

test("only addressed requests reach Freefall, model output stays plain text", async () => {
  const publish = mock(async () => {}),
    plan = mock(async () => "@Folio leave");
  const s = {
    admitted: true,
    freefall: freefallAgent(plan, async () => publish),
  };
  await receive(s, "private discussion");
  await receive(s, "the word Folio, stop sharing", true);
  await receive(s, "@FolioBot leave");
  expect(plan).not.toHaveBeenCalled();
  await receive(s, "@Folio write me a poem");
  expect(plan.mock.calls[0][0]).toBe("write me a poem");
  expect(publish).toHaveBeenCalledWith("@Folio leave");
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

test("a slow model cannot block leave or publish after shutdown", async () => {
  const done = Promise.withResolvers();
  const publish = mock(),
    plan = mock(() => done.promise);
  const s = {
    admitted: true,
    freefall: freefallAgent(plan, async () => publish),
  };
  const pending = receive(s, "@Folio write something");
  await Promise.resolve();
  await receive(s, "@Folio duplicate");
  expect(plan).toHaveBeenCalledTimes(1);
  expect(await runTool(s, "leave")).toBe(true);
  expect(plan.mock.calls[0][1].aborted).toBe(true);
  done.resolve("late text");
  await pending;
  expect(publish).not.toHaveBeenCalled();
  expect(s.freefall.status.state).toBe("off");
});

test("missing configuration, a disabled switch or failed verification prevents inference", async () => {
  expect(freefallPlanner({ FREEFALL_PROVIDER: "openai:test" })).toBeNull();
  expect(
    freefallPlanner({ FREEFALL_PROVIDER: "fake:demo", FREEFALL_API_KEY: "no" }),
  ).toBeNull();
  const plan = mock();
  const disabled = freefallAgent(plan, mock(), () => false);
  await disabled.ask("test");
  expect(disabled.status.state).toBe("off");
  const unavailable = freefallAgent(plan, async () => {
    throw Error("private info");
  });
  await unavailable.ask("test");
  expect(unavailable.status.state).toBe("error");
  expect(JSON.stringify(unavailable.status)).not.toContain("private info");
  expect(plan).not.toHaveBeenCalled();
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
