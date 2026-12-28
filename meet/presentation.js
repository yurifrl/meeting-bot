export function presentationController(driver) {
  let status,
    opening,
    owned = false,
    closed = false;
  let pending = Promise.resolve();
  let generation = { stoppedAt: -Infinity };
  function invalidate() {
    generation = { stoppedAt: Date.now() };
  }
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
    const before = generation;
    try {
      if (owned) {
        if ((await driver.active()) === true && !closed && !signal?.aborted)
          return report("sharing");
        // A loss of the track in Meet invalidates earlier requests too.
        if (generation === before) invalidate();
        return stop();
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
      if (generation === before) invalidate();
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
    settled: () => pending.then(() => status),
    canShare(issued) {
      return !closed && issued > generation.stoppedAt;
    },
    run(name, issued = Infinity) {
      if (name === "share_screen") {
        // Speech can be waiting for Whisper when a viewer stops presenting.
        if (issued <= generation.stoppedAt) return Promise.resolve(status);
        if (closed || opening) return pending;
        const before = generation;
        const start = new AbortController();
        opening = start;
        return enqueue(async () => {
          const result =
            before === generation ? await check(start.signal) : status;
          if (opening === start) opening = undefined;
          return result;
        });
      }
      if (name === "stop_sharing") {
        invalidate();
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
