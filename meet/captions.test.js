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
  expect(poll(3150)).toEqual([
    { speaker: "Ana", text: line.innerText, capturedAt: 0 },
  ]);
  expect(poll(5000)).toEqual([]);
  line.innerText += " thank you";
  poll(6000);
  expect(poll(8000)).toEqual([
    { speaker: "Ana", text: "thank you", capturedAt: 6000 },
  ]);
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
  expect(poll(500)).toEqual([
    { speaker: "Ana", text: "Bom dia", capturedAt: 0 },
  ]);
  expect(poll(700, true)).toEqual([
    { speaker: "Sam", text: "Hello", capturedAt: 0 },
  ]);
});

test("a replacement caption node cannot replay a spoken command", () => {
  const { add, rows, poll } = fixture();
  add("Ana", "Folio, share screen");
  poll(0);
  rows.shift();
  add("Ana", "Folio, share screen");
  expect(poll(1000)).toEqual([]);
  expect(poll(2000)).toEqual([
    { speaker: "Ana", text: "Folio, share screen", capturedAt: 0 },
  ]);
  rows.shift();
  add("Ana", "Folio, share screen please");
  poll(2200);
  expect(poll(4300)).toEqual([
    { speaker: "Ana", text: "please", capturedAt: 2200 },
  ]);
});

test("new speech after silence survives reuse of the same speaker row", () => {
  const { add, poll } = fixture();
  const line = add("Ana", "Vamos fazer isso.");
  poll(0);
  expect(poll(2000)).toEqual([
    { speaker: "Ana", text: "Vamos fazer isso.", capturedAt: 0 },
  ]);
  line.innerText = "Hoje";
  expect(poll(272000)).toEqual([]);
  line.innerText = "Hoje eu vou abrir o navegador.";
  expect(poll(273000)).toEqual([]);
  expect(poll(275000)).toEqual([
    { speaker: "Ana", text: line.innerText, capturedAt: 272000 },
  ]);
  expect(poll(276000)).toEqual([]);
  line.innerText = "Pronto";
  poll(411000);
  expect(poll(413000)).toEqual([
    { speaker: "Ana", text: "Pronto", capturedAt: 411000 },
  ]);
});

test("punctuation changes and partial rewrites never replay earlier commands", () => {
  const { add, poll } = fixture();
  const line = add("Ana", "Folio, share screen.");
  poll(0);
  expect(poll(2100)).toHaveLength(1);
  line.innerText = "Fólio share screen!";
  poll(7000);
  expect(poll(9100)).toEqual([]);
  line.innerText = "Folio, share screen. Thank you!";
  poll(14000);
  expect(poll(16100)).toEqual([
    { speaker: "Ana", text: "Thank you!", capturedAt: 14000 },
  ]);
  line.innerText = "Folio";
  poll(22000);
  line.innerText = "Folio, stop sharing.";
  poll(23000);
  expect(poll(25500)).toEqual([
    { speaker: "Ana", text: line.innerText, capturedAt: 22000 },
  ]);
  expect(poll(27000, true)).toEqual([]);
});
