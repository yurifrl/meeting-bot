import { test, expect } from "bun:test";
import { runInNewContext } from "node:vm";
import { sending, confirmation } from "./gesture.js";

const body = "@folio join meeting";
const visible = {
  closest: () => null,
  getAttribute: () => null,
  getClientRects: () => [{}],
};
test("require a trusted send of this exact invitation", () => {
  const button = { ...visible, ariaLabel: "Send" };
  const field = {
    ...visible,
    value: body,
    closest: (selector) =>
      selector.startsWith("form") ? { contains: (b) => b === button } : null,
  };
  const event = {
    type: "keydown",
    key: "Enter",
    isTrusted: true,
    target: field,
  };
  expect(sending(event, field)).toBe(true);
  for (const change of [
    { isTrusted: false },
    { defaultPrevented: true },
    { shiftKey: true },
    { key: " " },
    { target: {} },
    { repeat: true },
    { isComposing: true },
  ]) {
    expect(sending({ ...event, ...change }, field)).toBe(false);
  }
  const click = {
    type: "click",
    isTrusted: true,
    target: { closest: () => button },
  };
  expect(sending(click, field)).toBe(true);
  expect(sending({ ...click, isTrusted: false }, field)).toBe(false);
  expect(
    sending({ ...click, target: { closest: () => ({ ...button }) } }, field),
  ).toBe(false);
  button.ariaLabel = "Enviar uma mensagem";
  expect(sending(click, field)).toBe(true);
  button.disabled = true;
  expect(sending(click, field)).toBe(false);
  field.readOnly = true;
  expect(sending(event, field)).toBe(false);
  field.readOnly = false;
  for (field.value of [
    "@folio join meeting later",
    "@folio open my document",
    "join meeting",
  ])
    expect(sending(event, field)).toBe(false);
});

function row(messageId, senderName, isSelf) {
  return {
    ...visible,
    dataset: { messageId, senderName, isSelf },
    closest(selector) {
      return selector === "[data-is-self]" && isSelf != null ? this : null;
    },
    querySelector: (selector) =>
      selector.includes("dTKtvb") ? { innerText: body } : null,
  };
}

test("accept a local echo without allowing history or names to stand in for identity", () => {
  const rows = [row("history"), row("known"), row("other", undefined, "false")];
  for (const name of ["You", "Você", "Participant", "Ana", "x".repeat(201)])
    rows.push(row(name, name));
  rows.push({ ...row("hidden"), getClientRects: () => [] });
  expect(confirmation(rows, ["known"], body)).toBeUndefined();
  rows.push(row("posted"));
  expect(confirmation(rows, ["known"], body)).toBe("posted");
  expect(confirmation(rows, ["missing"], body)).toBeUndefined();
  expect(confirmation(rows, ["known"], "@folio leave")).toBeUndefined();
  expect(confirmation([row("self", "Ana", "true")], [], body)).toBe("self");
});

test("the packaged content script discards stale invitations and distinguishes pending admission", async () => {
  const bundle = await Bun.build({
    entrypoints: [new URL("./content.js", import.meta.url).pathname],
    target: "browser",
    format: "iife",
  });
  const listeners = {};
  const addEventListener = (name, fn) => (listeners[name] = fn);
  const field = {
    ...visible,
    isConnected: true,
    addEventListener() {},
    removeEventListener() {},
  };
  const location = { pathname: "/aaa-bbbb-ccc" };
  const rows = [row("old")];
  const requests = [];
  const notices = new Set();
  const timers = new Set();
  runInNewContext(await bundle.outputs[0].text(), {
    location,
    window: { addEventListener, navigation: { addEventListener } },
    document: {
      querySelectorAll: (selector) =>
        selector.startsWith("textarea") ? [field] : rows,
      body: { append: (node) => notices.add(node.textContent) },
      createElement: () => ({
        style: {},
        setAttribute() {},
        remove() {
          notices.delete(this.textContent);
        },
      }),
    },
    chrome: {
      runtime: {
        sendMessage(message) {
          const reply = Promise.withResolvers();
          requests.push({ message, reply });
          return reply.promise;
        },
      },
    },
    queueMicrotask,
    setInterval(fn) {
      timers.add(fn);
      return fn;
    },
    clearInterval: (fn) => timers.delete(fn),
    setTimeout() {},
  });
  function send(id, beforeCheck) {
    field.value = body;
    listeners.keydown({
      type: "keydown",
      key: "Enter",
      isTrusted: true,
      target: field,
    });
    field.value = "";
    rows.push(row(id));
    beforeCheck?.();
    for (const tick of timers) tick();
  }
  function switchRoom(path) {
    location.pathname = path;
    listeners.currententrychange();
  }
  send("stale", () => switchRoom("/ddd-eeee-fff"));
  expect(requests).toHaveLength(0);
  switchRoom("/aaa-bbbb-ccc");
  send("first");
  expect(requests[0].message).toEqual({ type: "invite", body, event: "first" });
  send("second");
  requests[1].reply.resolve("pending");
  await requests[1].reply.promise;
  requests[0].reply.resolve("active");
  await requests[0].reply.promise;
  expect([...notices]).toEqual([
    expect.stringContaining("still trying to join"),
  ]);
  switchRoom("/ddd-eeee-fff");
  expect(notices.size).toBe(0);
  send("third");
  switchRoom("/aaa-bbbb-ccc");
  switchRoom("/ddd-eeee-fff");
  requests[2].reply.resolve("active");
  await requests[2].reply.promise;
  expect(notices.size).toBe(0);
  send("fourth");
  requests[3].reply.resolve("active");
  await requests[3].reply.promise;
  expect([...notices]).toEqual([
    expect.stringContaining("already in this meeting"),
  ]);
});
