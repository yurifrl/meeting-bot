export function meetingCommand(text) {
  if (typeof text !== "string") return null;
  switch (text.trim().toLowerCase().replace(/\s+/g, " ")) {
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

  async function check(start) {
    try {
      if (owned) {
        if ((await driver.active()) === true && !closed)
          return report("sharing");
        // Meet may have ended the presentation outside Folio.
        if ((await stop()).error) return status;
      }
      if (!start || closed) return status;
      report("starting");
      owned = true;
      await driver.start();
      if ((await driver.active()) === true && !closed) return report("sharing");
    } catch {
      // Even a failed start can have opened a capture tab.
    }
    if ((await stop()).error || closed) return status;
    return report("error", "Could not verify screen sharing.");
  }

  // Serialize changes per meeting. Closing cancels any queued starts.
  function enqueue(action) {
    if (!closed) pending = pending.then(() => (closed ? status : action()));
    return pending;
  }
  return {
    get status() {
      return status;
    },
    run(name) {
      if (name === "share_screen") return enqueue(() => check(true));
      if (name === "stop_sharing") return enqueue(stop);
      return Promise.resolve({
        ...status,
        error: "Unknown presentation command.",
      });
    },
    refresh() {
      return enqueue(() =>
        status.state === "sharing" ? check(false) : status,
      );
    },
    close() {
      if (!closed) {
        closed = true;
        pending = pending.then(stop);
      }
      return pending;
    },
  };
}
