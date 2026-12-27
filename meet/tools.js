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
  s.freefall = desktopBridge(
    () => desktops.freefallEnabled(id),
    (source, text, signal) => desktops.forward(id, source, text, signal),
    (tool, cancel, issued) => runTool(s, tool, cancel, issued),
  );
  s.forward = (source, text, capturedAt = Date.now()) => {
    if (admitted(s)) return s.freefall.forward(source, text, capturedAt);
  };
}
