import { test, expect } from "bun:test";
import { sending, confirmation } from "./gesture.js";

const body = "@folio join meeting";
test("require a trusted send of this exact invitation", () => {
  const button = { ariaLabel: "Send", getAttribute: () => null };
  const field = {
    value: body,
    getClientRects: () => [{}],
    closest: () => ({ contains: (b) => b === button }),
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
  button.disabled = true;
  expect(sending(click, field)).toBe(false);
  for (field.value of [
    "@folio join meeting later",
    "@folio open my document",
    "join meeting",
  ])
    expect(sending(event, field)).toBe(false);
});

test("ignore old, backfilled and other participants' rows", () => {
  const node = (messageId, isSelf) => ({
    dataset: { messageId, isSelf },
    closest() {
      return this;
    },
  });
  const parse = (n) => ({
    body,
    event: n.dataset.messageId,
    bot: false,
    speaker: "Participant",
  });
  const rows = [node("history"), node("known"), node("other", "false")];
  expect(confirmation(rows, ["known"], body, parse)).toBeUndefined();
  rows.push(node("posted"));
  expect(confirmation(rows, ["known"], body, parse)).toBe("posted");
  expect(confirmation(rows, ["missing"], body, parse)).toBeUndefined();
  expect(
    confirmation(rows, ["known"], body, (n) => ({
      ...parse(n),
      speaker: "Alice",
    })),
  ).toBeUndefined();
});
