import { meetingCommand, presentationController } from "./presentation.js";
import { openSource, presenter } from "./presenter.js";
import { freefallAgent } from "./freefall.js";

function admitted(s) {
  return s?.admitted && !s.finished && !s.stopped;
}

export function leaveMeeting(s, reason) {
  if (s.stopped || s.finished) return;
  s.leaveReason = reason;
  s.stopped = true;
  s.freefall?.close();
  void s.presentation?.close();
}

export async function runTool(s, name) {
  if (!admitted(s)) return false;
  if (name === "leave") {
    leaveMeeting(s, "Left Meet on request");
    return true;
  }
  if (name === "start_desktop") return s.startDesktop?.() ?? false;
  if (!s.presentation || !["share_screen", "stop_sharing"].includes(name))
    return false;
  const status = await s.presentation.run(name);
  return (
    !status.error &&
    status.state === (name === "share_screen" ? "sharing" : "idle")
  );
}

// Only these exact tools can change meeting state. Model replies are data.
export function receive(s, text, voice = false) {
  if (!admitted(s) || typeof text !== "string") return;
  const prefix = voice
    ? /^\s*(?:hey,?\s+)?f[oó]lio[,.:]?\s+/i
    : /^\s*@folio\s+/i;
  if (!prefix.test(text)) return;
  const request = text.replace(prefix, "").trim();
  const command = meetingCommand(
    "@Folio " + (voice ? request.replace(/[.!?]$/, "") : request),
  );
  if (command) return runTool(s, command);
  return s.freefall?.ask(request);
}

export function installTools(s, code, browser, desktops) {
  const { id } = s;
  let starting = false;
  async function ready(signal) {
    if (!admitted(s) || signal?.aborted) throw Error("Meeting ended");
    // The pool registers the pod immediately. Don't block cancellation on Kubernetes.
    if (!starting && desktops.state(id) === "stopped") {
      starting = true;
      const settled = () => {
        starting = false;
      };
      Promise.resolve(desktops.start(id, true)).then(settled, settled);
    }
    const deadline = Date.now() + 90_000;
    while (admitted(s) && !signal?.aborted && Date.now() < deadline) {
      const state = desktops.state(id);
      if (state === "ready") return true;
      if (!starting && state === "stopped") break;
      await Bun.sleep(350);
    }
    throw Error("Desktop unavailable");
  }
  s.startDesktop = () => ready().catch(() => false);
  s.presentation = presentationController(
    presenter(
      async (signal) => {
        await ready(signal);
        signal.throwIfAborted();
        const endpoint = await browser("get", "cdp-url");
        signal.throwIfAborted();
        return openSource(endpoint, "https://meet.google.com/" + code);
      },
      (frame, end) => desktops.subscribe(id, frame, end),
    ),
  );
  s.freefall = freefallAgent(
    async (request, signal) => {
      await ready(signal);
      signal.throwIfAborted();
      return desktops.freefall(id, request, signal);
    },
    () => desktops.freefallEnabled(id),
  );
}
