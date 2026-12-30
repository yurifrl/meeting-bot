import { expect, mock, test } from "bun:test";
import { runInNewContext } from "node:vm";

const bundle = await Bun.build({
  entrypoints: [new URL("./desktop.js", import.meta.url).pathname],
  target: "browser",
  format: "esm",
});
const viewer = await bundle.outputs[0].text();

async function setup() {
  const sockets = [];
  const timers = new Map();
  const events = {};
  const nodes = {};
  const querySelector = (key) =>
    (nodes[key] ??= { querySelector, setAttribute() {}, close() {} });
  const canvas = querySelector("canvas");
  canvas.dataset = {};
  canvas.getContext = () => ({ drawImage() {}, clearRect() {} });
  class WebSocket {
    static OPEN = 1;
    sent = [];
    constructor() {
      sockets.push(this);
    }
    open() {
      this.readyState = WebSocket.OPEN;
      this.onopen();
      this.output({ close() {} });
    }
    send(line) {
      this.sent.push(line);
    }
    close(code = 1005) {
      this.readyState = 3;
      this.onclose({ code });
    }
  }
  class VideoDecoder {
    static isConfigSupported = () => ({ supported: true });
    constructor(callbacks) {
      Object.assign(sockets.at(-1), callbacks);
    }
    configure() {}
    close() {}
  }
  const window = { VideoDecoder };
  await runInNewContext(`(async () => {\n${viewer}\n})()`, {
    document: { querySelector, addEventListener() {} },
    location: { href: "https://folio.test/meeting/desktop" },
    window,
    parent: window,
    URL,
    WebSocket,
    VideoDecoder,
    performance,
    addEventListener: (name, fn) => (events[name] = fn),
    setTimeout(fn, ms) {
      timers.set(ms, fn);
      return ms;
    },
    clearTimeout: (ms) => timers.delete(ms),
  });
  return { sockets, timers, events, canvas, retry: nodes["#retry"] };
}

test("decoder loss reconnects with fresh frames and no replay, even after manual retry", async () => {
  const { sockets, timers, canvas, retry } = await setup();
  const first = sockets[0];
  first.open();
  first.error();
  expect([...timers.keys()]).toEqual([1000]);
  retry.onclick();
  expect(timers.has(1000)).toBe(false);
  const frame = { close: mock() };
  first.output(frame);
  expect(frame.close).toHaveBeenCalledTimes(1);
  expect(canvas.dataset.live).toBeUndefined();
  canvas.onblur();
  sockets[1].open();
  expect(sockets[1].sent).toEqual(["freefall status"]);
  expect(canvas.dataset.live).toBe("true");
});

test("brief connections back off, then require a manual retry", async () => {
  const { sockets, timers, retry } = await setup();
  for (const delay of [1000, 2000, 4000, 8000, 16000]) {
    sockets.at(-1).open();
    sockets.at(-1).close(1006);
    expect([...timers.keys()]).toEqual([delay]);
    timers.get(delay)();
  }
  sockets.at(-1).open();
  sockets.at(-1).close(1011);
  expect(timers.size).toBe(0);
  expect(retry.hidden).toBe(false);
});

test("failed upgrade, policy rejection and leaving cancel automatic retries", async () => {
  const { sockets, timers, retry, events } = await setup();
  sockets[0].close(1006);
  expect(timers.size).toBe(0);
  retry.onclick();
  sockets[1].open();
  sockets[1].close(1008);
  expect(timers.size).toBe(0);
  retry.onclick();
  sockets[2].open();
  sockets[2].close(1011);
  events.pagehide();
  expect(timers.size).toBe(0);
});
