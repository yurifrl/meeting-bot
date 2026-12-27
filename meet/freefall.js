// Deliver events verbatim. Only the meeting desktop decides what they mean.
export function desktopBridge(enabled, send, callTool) {
  const session = new AbortController();
  const { signal } = session;
  let status = { state: "ready" };
  let sequence = 0;
  let latestTool = 0;
  let latestStatus = 0;
  let pending = 0;
  function report(seq, state, message) {
    if (seq < latestStatus || signal.aborted) return;
    latestStatus = seq;
    status = { state, message };
  }
  return {
    get status() {
      return enabled()
        ? status
        : { state: "off", message: "Freefall is switched off" };
    },
    async forward(source, text) {
      if (signal.aborted || !enabled()) return;
      const seq = ++sequence;
      if (pending >= 32)
        return report(seq, "error", "Desktop event queue full.");
      // Stop and leave must reach the gateway even during a long task.
      pending++;
      try {
        const reply = await send(source, text, signal);
        if (signal.aborted || !enabled() || reply.cancel?.aborted) return;
        if (reply.tool && !reply.status && !reply.task && seq > latestTool) {
          latestTool = seq;
          if (!(await callTool(reply.tool, reply.cancel)) && seq === latestTool)
            report(seq, "error", "Could not confirm the meeting action.");
        } else if (reply.status === "unconfigured") {
          report(
            seq,
            "unconfigured",
            "Freefall needs a vision model and API key.",
          );
        } else if (reply.status === "done" && reply.actions > 0) {
          report(seq, "ready", "Freefall finished the desktop task");
        } else if (reply.status === "busy") {
          report(seq, "busy", "Freefall is busy. The new request did not run.");
        } else if (reply.status || reply.task) {
          report(
            seq,
            "error",
            "Freefall could not confirm completion. Check the desktop.",
          );
        }
      } catch {
        report(seq, "error", "Could not reach the meeting desktop.");
      } finally {
        pending--;
      }
    },
    close() {
      session.abort();
      status = { state: "off" };
    },
  };
}
