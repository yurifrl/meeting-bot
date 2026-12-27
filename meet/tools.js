import { meetingCommand, presentationController } from "./presentation.js";
import { openSource, presenter } from "./presenter.js";
import { freefallAgent, freefallPlanner } from "./freefall.js";

export function leaveMeeting(s, reason) {
  if (s.stopped || s.finished) return;
  s.leaveReason = reason;
  s.stopped = true;
  s.freefall?.close();
}

export async function runTool(s, name) {
  if (!s?.admitted || s.finished || s.stopped) return false;
  if (name === "leave") {
    leaveMeeting(s, "Left Meet on request");
    return true;
  }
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
  if (!s.admitted || s.finished || s.stopped || typeof text !== "string")
    return;
  const prefix = voice ? /^\s*(?:hey\s+)?f[oó]lio[,.:]?\s+/i : /^\s*@folio\s+/i;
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
  async function ready() {
    if (desktops.state(id) === "stopped") await desktops.start(id, true);
    const deadline = Date.now() + 20000;
    while (!s.stopped && !s.finished && Date.now() < deadline) {
      if (desktops.state(id) === "ready") return;
      await Bun.sleep(350);
    }
    throw Error("Desktop unavailable");
  }
  s.presentation = presentationController(
    presenter(
      async () => {
        await ready();
        const endpoint = await browser("get", "cdp-url");
        return openSource(endpoint, "https://meet.google.com/" + code);
      },
      (frame, end) => desktops.subscribe(id, frame, end),
    ),
  );
  s.freefall = freefallAgent(
    freefallPlanner(),
    async (signal) => {
      await ready();
      return desktops.freefall(id, signal);
    },
    () => desktops.freefallEnabled(id),
  );
}
