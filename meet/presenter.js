// Runs in the Listener's isolated tab. The sole source offered to Meet is
// this meeting's canvas. No OS capture picker, credentials or pod URL.
export function desktopSource(url) {
  if (window !== top || location.origin + location.pathname !== url)
    throw Error("Wrong Meet tab");
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 720;
  const context = canvas.getContext("2d", { alpha: false });
  const media = navigator.mediaDevices;
  const original = media.getDisplayMedia;
  let painted = 0,
    track,
    ended = false,
    pulse = performance.now();
  const decoder = new VideoDecoder({
    output(frame) {
      context.drawImage(frame, 0, 0);
      frame.close();
      painted = performance.now();
    },
    error() {
      stop();
    },
  });
  decoder.configure({ codec: "avc1.42E01F", optimizeForLatency: true });
  const find = (re) =>
    [...document.querySelectorAll('button,[role="button"]')].find(
      (b) =>
        !b.disabled &&
        b.getClientRects().length &&
        !b.closest("[data-message-id]") &&
        [
          b.ariaLabel,
          b.dataset.tooltip,
          b.innerText,
          ...(b.getAttribute("aria-labelledby")?.split(/\s+/) ?? []).map(
            (id) => document.getElementById(id)?.textContent,
          ),
        ].some((t) => t && re.test(t.trim())),
    );
  const sameRoom = () => location.origin + location.pathname === url;
  const controls = () => !!find(/^(leave call|sair da chamada|sair da ligação)/i);
  const presenting = () => window.folioPresenting(find);
  let lastConfirmed;
  const confirmed = (now) =>
    track?.readyState === "live" &&
    lastConfirmed !== undefined &&
    now - lastConfirmed < 5000;
  async function capture() {
    if (ended || !painted || track || !sameRoom() || !controls())
      throw new DOMException("No presentation source", "NotAllowedError");
    const stream = canvas.captureStream(15);
    track = stream.getVideoTracks()[0];
    track.contentHint = "detail";
    track.onended = stop;
    return stream;
  }
  function stop() {
    if (ended) return;
    ended = true;
    clearInterval(keep);
    if (media.getDisplayMedia === capture) media.getDisplayMedia = original;
    if (track?.readyState === "live") {
      track.onended = null;
      track.stop();
      track.dispatchEvent(new Event("ended"));
    }
    if (decoder.state !== "closed") decoder.close();
  }
  const keep = setInterval(() => {
    // The desktop only sends changes. Keep static content visible, but stop
    // if the Listener lost control of the tab or left the meeting.
    const now = performance.now();
    if (now - pulse > 10000 || !sameRoom()) return stop();
    if (track && !confirmed(now) && !controls()) return stop();
    if (track && now - painted > 500) context.drawImage(canvas, 0, 0);
  }, 1000);
  return {
    frame(data) {
      if (ended || decoder.decodeQueueSize > 30) return stop();
      const packet = Uint8Array.fromBase64(data);
      decoder.decode(
        new EncodedVideoChunk({
          type: packet[0] === 1 ? "key" : "delta",
          data: packet.subarray(1),
          timestamp: Math.round(performance.now() * 1000),
        }),
      );
    },
    start() {
      if (!painted || ended || !sameRoom() || track || presenting()) return false;
      const button = find(
        /^(compartilhar tela|apresentar agora|present now|share screen|share your screen)$/i,
      );
      // null means no click was attempted. Only this case may be retried.
      if (!button || !controls()) return null;
      media.getDisplayMedia = capture;
      button.click();
      return true;
    },
    info() {
      pulse = performance.now();
      // Meet can redraw the toolbar while sending the same live track.
      // Require a positive confirmation first. A stopped track, departure
      // or explicit stop must still take effect immediately.
      const live = !ended && sameRoom();
      const visible = live && controls();
      if (visible && track?.readyState === "live" && presenting())
        lastConfirmed = pulse;
      return {
        ready: painted > 0 && visible,
        ended: !live || (!!track && track.readyState !== "live"),
        sharing: live && confirmed(pulse),
      };
    },
    stop,
  };
}

// Use one connection for the frame stream. The regular agent-browser polling
// loop stays independent so video backpressure cannot drop incoming speech.
export async function openSource(endpoint, url) {
  if (!/^ws:\/\/(?:127\.0\.0\.1|localhost):\d+\//.test(endpoint))
    throw Error("Local browser unavailable");
  const socket = new WebSocket(endpoint);
  let id = 0,
    sessionId;
  const waiting = new Map();
  function close() {
    for (const reject of waiting.values()) reject();
    waiting.clear();
    socket.close();
  }
  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const seq = ++id;
      const timer = setTimeout(() => settle(), 4000);
      function settle(response) {
        clearTimeout(timer);
        waiting.delete(seq);
        if (!response || response.error || response.result?.exceptionDetails)
          return reject(Error("Browser presentation unavailable"));
        resolve(response.result);
      }
      waiting.set(seq, settle);
      if (!method) socket.onopen = () => settle({ result: true });
      else if (socket.readyState !== WebSocket.OPEN) settle();
      else socket.send(JSON.stringify({ id: seq, method, params, sessionId }));
    });
  socket.onmessage = ({ data }) => {
    const response = JSON.parse(data);
    waiting.get(response.id)?.(response);
  };
  socket.onerror = socket.onclose = close;
  try {
    await request();
    const { targetInfos } = await request("Target.getTargets");
    const tab = targetInfos.find((target) => {
      if (target.type !== "page" || !target.url.startsWith(url)) return false;
      const page = new URL(target.url);
      return page.origin + page.pathname === url;
    });
    if (!tab) throw Error("Meet tab unavailable");
    ({ sessionId } = await request("Target.attachToTarget", {
      targetId: tab.targetId,
      flatten: true,
    }));
    const { result } = await request("Runtime.evaluate", {
      expression: "(" + desktopSource + ")(" + JSON.stringify(url) + ")",
    });
    if (!result?.objectId) throw Error("Missing presentation source");
    return {
      close,
      async call(method, ...args) {
        const r = await request("Runtime.callFunctionOn", {
          objectId: result.objectId,
          functionDeclaration:
            "function(method,...args){return this[method](...args)}",
          arguments: [method, ...args].map((value) => ({ value })),
          returnByValue: true,
          userGesture: method === "start",
        });
        return r.result.value;
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

export function presenter(open, subscribe) {
  let source, unsubscribe, lost;
  return {
    async start(signal) {
      signal?.throwIfAborted();
      source = await open(signal);
      signal?.throwIfAborted();
      lost = false;
      let queued = 0;
      const current = source;
      const fail = () => {
        if (source === current) lost = true;
      };
      unsubscribe = subscribe((packet) => {
        if (signal?.aborted || lost || queued >= 20 || packet.byteLength < 2)
          return fail();
        queued++;
        current
          .call("frame", Buffer.from(packet).toString("base64"))
          .catch(fail)
          .finally(() => queued--);
      }, fail);
      const deadline = Date.now() + 15000;
      let requested = false;
      while (!lost && !signal?.aborted && Date.now() < deadline) {
        const info = await source.call("info");
        if (info.ended || lost || signal?.aborted) break;
        if (info.sharing) return;
        if (info.ready && !requested) {
          const clicked = await source.call("start");
          if (signal?.aborted || (clicked !== null && clicked !== true)) break;
          requested = clicked === true;
        }
        await Bun.sleep(200);
      }
      throw Error("Presentation did not start");
    },
    async active() {
      if (!source || lost) return false;
      const info = await source.call("info");
      return !info.ended && info.sharing;
    },
    async stop() {
      unsubscribe?.();
      unsubscribe = undefined;
      if (!source) return;
      // Keep the source for a retry until the browser acknowledges the stop.
      await source.call("stop");
      source.close();
      source = undefined;
    },
  };
}
