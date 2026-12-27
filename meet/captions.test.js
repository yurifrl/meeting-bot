import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { readCaptions } from "./captions.js";

function fixture() {
  const window = {};
  const rows = [];
  const clicks = [];
  const controls = [];
  const button = (ariaLabel, message = false) => ({
    ariaLabel,
    dataset: {},
    getClientRects: () => [1],
    closest: () => message,
    click: () => clicks.push(ariaLabel),
  });
  const document = {
    querySelector: () => (rows.length ? { children: rows } : null),
    querySelectorAll: () => controls,
  };
  function add(speaker, text) {
    const body = { innerText: text };
    rows.push({
      closest: () => null,
      children: [{ querySelector: () => ({ innerText: speaker }) }, body],
    });
    return body;
  }
  const poll = (now, stop = false) =>
    runInNewContext("(" + readCaptions + ")(" + stop + ")", {
      document,
      window,
      Date: { now: () => now },
    });
  return { add, button, controls, rows, poll, clicks };
}

test("opens only the real captions menu and waits for the enable control", () => {
  const { controls, button, poll, clicks } = fixture();
  controls.push(button("Ativar legendas", true), button("Legendas e tradução"));
  poll(0);
  poll(300);
  controls.push(button("Ativar legendas"));
  poll(750);
  poll(1500);
  expect(clicks).toEqual(["Legendas e tradução", "Ativar legendas"]);
});

test("caption revisions settle once and long rows emit only new words", () => {
  const { add, poll } = fixture();
  const line = add("Ana", "Folio, stop");
  expect(poll(0)).toEqual([]);
  line.innerText = "Folio, stop sharing";
  expect(poll(1100)).toEqual([]);
  expect(poll(2400)).toEqual([]);
  expect(poll(3150)).toEqual([{ speaker: "Ana", text: line.innerText }]);
  expect(poll(5000)).toEqual([]);
  line.innerText += " thank you";
  poll(6000);
  expect(poll(8000)).toEqual([{ speaker: "Ana", text: "thank you" }]);
  line.innerText = "Folio, stop sharing. Thank you!";
  poll(8100);
  expect(poll(11000)).toEqual([]);
});

test("removed lines and pending speech flush once, ignoring panel controls", () => {
  const { add, rows, poll } = fixture();
  add("Ana", "Bom dia");
  add("Sam", "Hello");
  rows.push({ children: [{}] });
  poll(0);
  rows.shift();
  expect(poll(500)).toEqual([{ speaker: "Ana", text: "Bom dia" }]);
  expect(poll(700, true)).toEqual([{ speaker: "Sam", text: "Hello" }]);
});

test("a replacement caption node cannot replay a spoken command", () => {
  const { add, rows, poll } = fixture();
  add("Ana", "Folio, share screen");
  poll(0);
  rows.shift();
  add("Ana", "Folio, share screen");
  expect(poll(1000)).toEqual([]);
  expect(poll(2000)).toEqual([{ speaker: "Ana", text: "Folio, share screen" }]);
  rows.shift();
  add("Ana", "Folio, share screen please");
  poll(2200);
  expect(poll(4300)).toEqual([{ speaker: "Ana", text: "please" }]);
});
