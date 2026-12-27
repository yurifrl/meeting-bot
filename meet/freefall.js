// The Listener forwards one addressed request. Only the desktop runs Freefall.
export function freefallAgent(run, enabled = () => true) {
  const session = new AbortController();
  const { signal } = session;
  let status = { state: "ready" };
  let last = 0;
  return {
    get status() {
      if (!enabled())
        return { state: "off", message: "Freefall is switched off" };
      return status;
    },
    async ask(request) {
      if (
        !enabled() ||
        signal.aborted ||
        status.state === "working" ||
        Date.now() - last < 5000 ||
        typeof request !== "string" ||
        !request.trim() ||
        request.includes("\0") ||
        request.length > 1000
      )
        return;
      last = Date.now();
      status = { state: "working", message: "Freefall is using the desktop…" };
      try {
        const result = await run(request, signal);
        signal.throwIfAborted();
        if (!enabled() || !result) return;
        if (result.status === "unconfigured") {
          status = {
            state: "local",
            message: "No model key. You can still use @Folio open a browser.",
          };
        } else if (result.status === "done" && result.actions > 0) {
          status = {
            state: "ready",
            message: "Freefall finished the desktop task",
          };
        } else {
          status = {
            state: "error",
            message:
              "Freefall could not confirm completion. Check the desktop.",
          };
        }
      } catch {
        if (!signal.aborted)
          status = {
            state: "error",
            message: "Freefall could not reach the desktop agent.",
          };
      } finally {
        if (status.state === "working") status = { state: "ready" };
      }
    },
    close() {
      session.abort();
      status = { state: "off" };
    },
  };
}
