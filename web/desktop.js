const canvas = document.querySelector("canvas");
const ctx = canvas.getContext("2d", { alpha: false });
const status = document.querySelector("section");
const retry = document.querySelector("#retry");
const input = document.querySelector("input");
const config = { codec: "avc1.42E01F", optimizeForLatency: true };
let socket;

function report(freefall) {
  if (parent !== window) parent.postMessage({ freefall }, location.origin);
}

addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.source !== parent) return;
  const request = event.data?.freefall;
  if (typeof request !== "string" || !/^(on|off|run .+)$/.test(request)) return;
  if (canvas.dataset.live && socket?.readyState === WebSocket.OPEN)
    send("freefall " + request);
  else report("disconnected");
});

function failed(message, reconnect = true) {
  report("disconnected");
  status.hidden = false;
  status.querySelector("p").textContent = message;
  retry.hidden = !reconnect;
  delete canvas.dataset.live;
}

function connect() {
  status.querySelector("p").textContent = "Connecting to TailRemote…";
  retry.hidden = true;
  const url = new URL("stream", location.href);
  url.protocol = "wss:";
  const ws = (socket = new WebSocket(url));
  ws.binaryType = "arraybuffer";
  const timeout = setTimeout(() => ws.close(), 20000);
  const decoder = new VideoDecoder({
    output(frame) {
      ctx.drawImage(frame, 0, 0);
      frame.close();
      clearTimeout(timeout);
      if (!canvas.dataset.live) ws.send("freefall status");
      canvas.dataset.live = "true";
      status.hidden = true;
    },
    error: () => ws.close(),
  });
  decoder.configure(config);
  ws.onmessage = ({ data }) => {
    if (typeof data === "string") return report(data.slice(9));
    if (decoder.state !== "configured" || decoder.decodeQueueSize > 30)
      return ws.close();
    decoder.decode(
      new EncodedVideoChunk({
        type: new Uint8Array(data)[0] === 1 ? "key" : "delta",
        timestamp: Math.round(performance.now() * 1000),
        data: new Uint8Array(data, 1),
      }),
    );
  };
  ws.onclose = () => {
    clearTimeout(timeout);
    if (decoder.state !== "closed") decoder.close();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    failed("Desktop disconnected.");
  };
}

function send(line) {
  if (canvas.dataset.live && socket?.readyState === WebSocket.OPEN)
    socket.send(line);
}

function move(event) {
  const rect = canvas.getBoundingClientRect();
  const scale = (v) => Math.round(65535 * Math.max(0, Math.min(1, v)));
  const x = scale((event.clientX - rect.left) / rect.width);
  const y = scale((event.clientY - rect.top) / rect.height);
  send("move " + x + " " + y);
}
canvas.onpointermove = move;
canvas.onpointerdown = (event) => {
  event.preventDefault();
  canvas.focus({ preventScroll: true });
  canvas.setPointerCapture(event.pointerId);
  move(event);
  send("button " + event.button + " 1");
};
canvas.onpointerup = (event) => {
  move(event);
  send("button " + event.button + " 0");
};
canvas.oncontextmenu = (event) => event.preventDefault();
canvas.onwheel = (event) => {
  event.preventDefault();
  move(event);
  send("wheel " + Math.round(event.deltaX) + " " + Math.round(event.deltaY));
};
canvas.onkeyup = canvas.onkeydown = (event) => {
  event.preventDefault();
  if (event.repeat || !event.code) return;
  const mods =
    +event.shiftKey + 2 * event.ctrlKey + 4 * event.altKey + 8 * event.metaKey;
  send(
    "key " + Number(event.type === "keydown") + " " + mods + " " + event.code,
  );
};
canvas.onpointercancel = canvas.onblur = () => send("release");

// Touch keyboards can produce text without physical key codes.
document.querySelector("#type").onclick = () => input.focus();
input.onbeforeinput = (event) => {
  event.preventDefault();
  const code = { deleteContentBackward: "Backspace", insertLineBreak: "Enter" }[
    event.inputType
  ];
  if (code) {
    send("key 1 0 " + code);
    send("key 0 0 " + code);
  } else if (event.data) {
    for (const char of event.data.slice(0, 256).replace(/[\r\n\0]/g, " "))
      send("text " + char);
  }
};
addEventListener("pagehide", () => socket?.close());
retry.onclick = connect;
if (
  window.VideoDecoder &&
  (await VideoDecoder.isConfigSupported(config)).supported
)
  connect();
else
  failed(
    "This browser needs H.264 WebCodecs support to open the desktop.",
    false,
  );
