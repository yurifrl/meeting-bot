export function meetingCommand(text) {
  if (typeof text !== "string") return null;
  switch (text.trim().toLowerCase().replace(/\s+/g, " ")) {
    case "@folio start desktop":
    case "@folio iniciar desktop":
      return "start_desktop";
    case "@folio share screen":
    case "@folio compartilhar tela":
      return "share_screen";
    case "@folio stop sharing":
    case "@folio parar compartilhamento":
      return "stop_sharing";
    case "@folio leave":
    case "@folio sair":
      return "leave";
    default:
      return null;
  }
}

export function presentationController(driver) {
  let status,
    opening,
    owned = false,
    closed = false;
  let pending = Promise.resolve();
  function report(state, error = null) {
    return (status = Object.freeze({ state, error }));
  }
  report("idle");

  // Keep ownership until the driver confirms that the track is gone.
  async function stop() {
    if (owned) {
      report("stopping");
      try {
        await driver.stop();
        owned = (await driver.active()) !== false;
      } catch {
        // Driver errors may include private content from the meeting.
      }
    }
    const error = owned
      ? "Could not confirm that screen sharing stopped."
      : null;
    return report(closed ? "closed" : error ? "error" : "idle", error);
  }

  async function check(signal) {
    if (signal?.aborted) return status;
    try {
      if (owned) {
        if ((await driver.active()) === true && !closed && !signal?.aborted)
          return report("sharing");
        // Meet may have ended the presentation outside Folio.
        if ((await stop()).error) return status;
      }
      if (!signal || signal.aborted) return status;
      report("starting");
      owned = true;
      await driver.start(signal);
      signal.throwIfAborted();
      if ((await driver.active()) === true && !signal.aborted)
        return report("sharing");
    } catch {
      // Even a failed start can have opened a capture tab.
    }
    if ((await stop()).error || closed || signal?.aborted) return status;
    return report("error", "Could not verify screen sharing.");
  }

  // Cancel immediately, but release the source in sequence with any open in flight.
  function cancelStart() {
    opening?.abort();
    opening = undefined;
  }
  function enqueue(action) {
    if (!closed) pending = pending.then(() => (closed ? status : action()));
    return pending;
  }
  return {
    get status() {
      return status;
    },
    run(name) {
      if (name === "share_screen") {
        if (closed || opening) return pending;
        const start = new AbortController();
        opening = start;
        return enqueue(async () => {
          const result = await check(start.signal);
          if (opening === start) opening = undefined;
          return result;
        });
      }
      if (name === "stop_sharing") {
        cancelStart();
        return enqueue(stop);
      }
      return Promise.resolve({
        ...status,
        error: "Unknown presentation command.",
      });
    },
    refresh() {
      return enqueue(() => (status.state === "sharing" ? check() : status));
    },
    close() {
      if (!closed) {
        closed = true;
        cancelStart();
        pending = pending.then(stop);
      }
      return pending;
    },
  };
}
