import { microphone, pcmWav } from "./voice.js";

const canvas = document.querySelector("canvas");
const ctx = canvas.getContext("2d", { alpha: false });
const status = document.querySelector("section");
const retry = document.querySelector("#retry");
const input = document.querySelector("input");
const dialog = document.querySelector("dialog");
const pasteText = document.querySelector("#pasteText");
const notice = document.querySelector("output");
const config = { codec: "avc1.42E01F", optimizeForLatency: true };
const retryDelays = [1000, 2000, 4000, 8000, 16000];
let socket, noticeTimer, retryTimer;
let attempts = 0;
let leaving = false;
const playback = document.querySelector("#playback");
const micButton = document.querySelector("#mic");
let mic;

function mute(message) {
  mic?.stop();
  mic = null;
  micButton.textContent = "Mic off";
  micButton.setAttribute("aria-pressed", "false");
  if (message) notify(message);
}

// The viewer supplies only the audio devices. Recording and recognition
// belong to the Linux app. A remote input event can never turn on this mic.
micButton.onclick = () => {
  if (mic) return mute();
  if (document.hidden || !canvas.dataset.live) return;
  micButton.textContent = "Cancel mic";
  mic = microphone(window, {
    onStream(pcm) {
      if (
        socket?.readyState !== WebSocket.OPEN ||
        socket.bufferedAmount > 65536
      )
        return mute("Desktop audio disconnected.");
      if (micButton.getAttribute("aria-pressed") !== "true") {
        micButton.textContent = "Mic on";
        micButton.setAttribute("aria-pressed", "true");
        notify("Sending mic to the desktop for up to 20 seconds.");
      }
      const packet = new Uint8Array(1 + pcm.length);
      packet[0] = 2;
      packet.set(pcm, 1);
      socket.send(packet);
    },
    onError: mute,
    onLimit: () => mute("Desktop microphone stopped."),
  });
  return mic.start();
};
document.addEventListener("visibilitychange", () => {
  if (document.hidden) mute();
});
document.querySelector("#debugger").onclick = () => {
  canvas.focus({ preventScroll: true });
  send("release");
  send("key 1 6 KeyD");
  send("key 0 6 KeyD");
  send("release");
};

function stopPlayback() {
  if (!playback.src) return;
  playback.pause();
  URL.revokeObjectURL(playback.src);
  playback.removeAttribute("src");
  playback.load();
}
playback.onended = stopPlayback;

function playAudio(packet) {
  stopPlayback();
  if (packet[0] === 4) return;
  if (packet.length < 3 || packet.length > 640001 || packet.length % 2 !== 1)
    return;
  const url = URL.createObjectURL(pcmWav(packet.subarray(1)));
  playback.src = url;
  playback.play().catch(() => {
    if (playback.src !== url) return;
    stopPlayback();
    notify("Click the desktop, then press Play again.");
  });
}

function notify(text) {
  notice.textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (notice.textContent = ""), 3500);
}

function report(freefall) {
  if (parent !== window) parent.postMessage({ freefall }, location.origin);
}

addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.source !== parent) return;
  const request = event.data?.freefall;
  if (typeof request !== "string") return;
  if (request !== "on" && request !== "off") {
    if (!request.startsWith("run ")) return;
    if (
      request.length > 1004 ||
      !request.slice(4).trim() ||
      /[\r\n\0]/.test(request)
    )
      return report("unsupported");
  }
  if (canvas.dataset.live && socket?.readyState === WebSocket.OPEN)
    send("freefall " + request);
  else report("disconnected");
});

function failed(message, reconnect = true) {
  report("disconnected");
  dialog.close();
  status.hidden = false;
  status.querySelector("p").textContent = message;
  retry.hidden = !reconnect;
  delete canvas.dataset.live;
}

function connect() {
  if (leaving || socket) return;
  clearTimeout(retryTimer);
  status.querySelector("p").textContent = "Connecting to TailRemote…";
  retry.hidden = true;
  const url = new URL("stream", location.href);
  url.searchParams.set("audio", "1");
  url.protocol = "wss:";
  const ws = (socket = new WebSocket(url));
  ws.binaryType = "arraybuffer";
  let opened = false;
  let liveAt;
  ws.onopen = () => (opened = true);
  const timeout = setTimeout(() => ws.close(), 20000);
  const current = () =>
    !leaving && socket === ws && ws.readyState === WebSocket.OPEN;
  const decoder = new VideoDecoder({
    output(frame) {
      try {
        if (!current()) return;
        ctx.drawImage(frame, 0, 0);
      } finally {
        frame.close();
      }
      if (canvas.dataset.live) return;
      clearTimeout(timeout);
      liveAt = performance.now();
      ws.send("freefall status");
      canvas.dataset.live = "true";
      status.hidden = true;
    },
    error: () => ws.close(),
  });
  decoder.configure(config);
  ws.onmessage = ({ data }) => {
    if (!current()) return;
    if (data === "paste sent") return notify("Paste sent to desktop.");
    if (data === "paste busy") return notify("Desktop busy. Try again.");
    if (data === "paste error") return notify("Could not paste text.");
    if (typeof data === "string") {
      if (data.startsWith("freefall ")) report(data.slice(9));
      return;
    }
    const packet = new Uint8Array(data);
    if (packet[0] === 3 || packet[0] === 4) return playAudio(packet);
    if (
      packet.length < 2 ||
      decoder.state !== "configured" ||
      decoder.decodeQueueSize > 30
    )
      return ws.close();
    try {
      decoder.decode(
        new EncodedVideoChunk({
          type: packet[0] === 1 ? "key" : "delta",
          timestamp: Math.round(performance.now() * 1000),
          data: new Uint8Array(data, 1),
        }),
      );
    } catch {
      ws.close();
    }
  };
  ws.onclose = ({ code }) => {
    clearTimeout(timeout);
    if (decoder.state !== "closed") decoder.close();
    if (socket !== ws) return;
    socket = undefined;
    mute();
    stopPlayback();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (leaving) return;
    // A rejected upgrade can hide an HTTP 403 behind code 1006. Only retry
    // accepted streams, and let the operator recover from policy failures.
    if (liveAt !== undefined && performance.now() - liveAt >= 30000) attempts = 0;
    if (
      !opened ||
      ![1000, 1001, 1005, 1006, 1011, 1012, 1013, 1014].includes(code) ||
      attempts >= retryDelays.length
    )
      return failed("Desktop disconnected.");
    failed("Desktop disconnected. Reconnecting…");
    retryTimer = setTimeout(connect, retryDelays[attempts++]);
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
  // Leave the paste shortcut to the browser so we get a real paste event.
  if (
    (event.ctrlKey || event.metaKey) &&
    (event.key?.toLowerCase() === "v" || event.code === "KeyV")
  )
    return;
  event.preventDefault();
  if (event.repeat || !event.code) return;
  const mods =
    +event.shiftKey + 2 * event.ctrlKey + 4 * event.altKey + 8 * event.metaKey;
  send(
    "key " + Number(event.type === "keydown") + " " + mods + " " + event.code,
  );
};
canvas.onpointercancel = canvas.onblur = () => send("release");

// Only user-initiated plain text can enter the meeting clipboard.
function paste(text) {
  if (!text || text.includes("\0")) return pasteError("Paste plain text only.");
  const line = "paste " + JSON.stringify(text);
  if (new TextEncoder().encode(line).length > 16384)
    return pasteError("Paste a smaller selection (16 KiB limit).");
  send(line);
  if (dialog.open) dialog.close();
}
function pasteError(message) {
  if (!dialog.open) return notify(message);
  pasteText.setCustomValidity(message);
  pasteText.reportValidity();
  pasteText.setCustomValidity("");
}
canvas.onpaste = input.onpaste = (event) => {
  event.preventDefault();
  if (event.isTrusted) paste(event.clipboardData?.getData("text/plain"));
};
document.querySelector("#paste").onclick = () => dialog.showModal();
dialog.querySelector("button").onclick = () => dialog.close();
dialog.onclose = () => {
  pasteText.value = "";
  canvas.focus({ preventScroll: true });
};
dialog.querySelector("form").onsubmit = (event) => {
  event.preventDefault();
  paste(pasteText.value);
};

// Touch keyboards can produce text without physical key codes.
document.querySelector("#type").onclick = () => input.focus();
input.onbeforeinput = (event) => {
  event.preventDefault();
  if (event.inputType === "insertFromPaste") return;
  const code = {
    deleteContentBackward: "Backspace",
    insertLineBreak: "Enter",
  }[event.inputType];
  if (code) {
    send("key 1 0 " + code);
    send("key 0 0 " + code);
  } else if (event.data) {
    for (const char of event.data.slice(0, 256).replace(/[\r\n\0]/g, " "))
      send("text " + char);
  }
};
addEventListener("pagehide", () => {
  leaving = true;
  clearTimeout(retryTimer);
  mute();
  stopPlayback();
  socket?.close();
});
retry.onclick = () => {
  attempts = 0;
  connect();
};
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
