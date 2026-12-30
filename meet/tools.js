import { presentationController } from "./presentation.js";
import { openSource, presenter } from "./presenter.js";
import { desktopBridge } from "./freefall.js";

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

export async function runTool(s, name, cancel, issued) {
  if (!admitted(s) || cancel?.aborted) return false;
  if (name === "leave") {
    leaveMeeting(s, "Left Meet on request");
    return true;
  }
  if (name === "start_desktop") return s.startDesktop?.() ?? false;
  if (!s.presentation || !["share_screen", "stop_sharing"].includes(name))
    return false;
  const stop = () => void s.presentation.run("stop_sharing");
  if (name === "share_screen")
    cancel?.addEventListener("abort", stop, { once: true });
  try {
    const status = await s.presentation.run(name, issued);
    return (
      !status.error &&
      status.state === (name === "share_screen" ? "sharing" : "idle")
    );
  } finally {
    cancel?.removeEventListener("abort", stop);
  }
}

export function installTools(s, code, browser, desktops, meeting) {
  const { id } = s;
  let starting = false;
  const seconds = Number(process.env.FOLIO_DESKTOP_STARTUP_SECONDS);
  const startupMs =
    1000 * (Number.isFinite(seconds) && seconds > 0 ? seconds : 600);
  async function ready(signal, handoff = false) {
    if (!admitted(s) || signal?.aborted) throw Error("Meeting ended");
    if (handoff && s.otherParticipants === false) throw Error("Meeting empty");
    // The pool registers the pod immediately. Don't block cancellation on Kubernetes.
    if (!starting && desktops.state(id) === "stopped") {
      starting = true;
      const settled = () => {
        starting = false;
      };
      Promise.resolve(desktops.start(id, true)).then(settled, settled);
    }
    const turn = desktops.turn(id);
    const deadline = Date.now() + (handoff ? startupMs : 90_000);
    while (admitted(s) && !signal?.aborted && Date.now() < deadline) {
      const state = desktops.state(id);
      if (handoff && (turn?.aborted || !desktops.freefallEnabled(id))) break;
      if (state === "ready") {
        if (!handoff) return true;
        const agent = desktops.agent(id);
        if (agent) return agent;
        if (desktops.agentError(id)) break;
      }
      if (state === "error" || (!starting && state === "stopped")) break;
      await Bun.sleep(350);
    }
    if (
      handoff &&
      admitted(s) &&
      !signal?.aborted &&
      !turn?.aborted &&
      Date.now() >= deadline &&
      desktops.state(id) !== "ready"
    )
      void desktops.stop(id);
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
  s.freefall = desktopBridge({
    enabled: () => desktops.freefallEnabled(id),
    meeting,
    desktop: () => desktops.agent(id),
    turn: (lifetime) => desktops.turn(id, lifetime),
    start: (signal) => ready(signal, true),
    callTool: (tool, cancel, issued) => runTool(s, tool, cancel, issued),
    sharing: () => s.presentation.status.state === "sharing",
    canShare: (issued) => s.presentation.canShare(issued),
    presentation: () => s.presentation.settled(),
    notify: (message) => s.notify?.(message),
  });
  s.forward = (source, text, capturedAt = Date.now(), requestId) => {
    if (admitted(s))
      return s.freefall.forward(source, text, capturedAt, requestId);
  };
}
