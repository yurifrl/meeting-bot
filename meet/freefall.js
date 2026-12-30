export const notices = Object.freeze({
  joined: "Folio · I’ve joined. I’m listening and transcribing.",
  starting: "Folio · Starting the desktop. I’ll let you know when it’s ready.",
  ready: "Folio · The desktop is ready.",
  sharing: "Folio · I’m sharing the desktop.",
  stopped: "Folio · Screen sharing is off.",
  startupFailed: "Folio · The desktop couldn’t start. I’m still listening.",
  stopFailed: "Folio · I couldn’t confirm that sharing stopped.",
  shareFailed: "Folio · I couldn’t confirm screen sharing.",
  lost: "Folio · The desktop disconnected. I’m still listening. Check any unfinished work.",
  unavailable:
    "Folio · I couldn’t process the request. Check the AI settings in Folio.",
  taskFailed:
    "Folio · I couldn’t confirm the task finished. Please check the desktop.",
  canceled: "Folio · I canceled the pending desktop task.",
  busy: "Folio · The desktop is busy. This request didn’t run.",
  done: "Folio · I finished the desktop task.",
});

// Shared, text-only service. Each request carries just this utterance and
// public presentation state. A desktop uses its own authenticated endpoint.
export async function meetingAI(event, signal) {
  const endpoint = process.env.FOLIO_MEETING_AI;
  if (!endpoint) throw Error("Meeting AI unavailable");
  const response = await fetch(new URL("/events", endpoint), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(event),
    signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
    redirect: "error",
  });
  if (!response.ok) throw Error("Meeting AI unavailable");
  return response.json();
}

export function desktopBridge({
  enabled,
  meeting = meetingAI,
  desktop,
  turn,
  start,
  callTool,
  sharing,
  canShare,
  presentation,
  notify,
}) {
  const session = new AbortController();
  const { signal } = session;
  const decisions = new Set();
  const seen = new Set();
  const shares = new Map();
  const waiting = new Set();
  let owner, startup, ignoredVoice;
  let batches = 0;
  let audioSource = "listener";
  let version = 0;
  let status = { state: "ready" };
  let work = Promise.resolve();
  let queued = 0;
  const live = () => !signal.aborted && enabled();
  function report(state, message, notice) {
    if (!live()) return;
    status = { state, message };
    if (notice) notify(notice);
  }

  // Finish interpreting pre-handoff events before switching. Neither desktop
  // startup nor GUI work is part of this barrier. Stop and leave stay live.
  function adopt() {
    if (!live() || owner || decisions.size) return;
    const next = desktop();
    if (!next || next.signal.aborted) return;
    owner = next;
    batches = 0;
    audioSource = "listener";
    version++;
    next.signal.addEventListener(
      "abort",
      () => {
        if (owner !== next) return;
        owner = undefined;
        version++;
        shares.clear();
        if (signal.aborted) return;
        if (next.signal.reason === "lost") {
          void callTool("stop_sharing");
          report("error", "Desktop disconnected.", notices.lost);
        } else if (queued) {
          report("error", "Desktop control changed.", notices.taskFailed);
        }
      },
      { once: true, signal },
    );
  }
  async function transfer() {
    if (decisions.size) await Promise.allSettled([...decisions]);
    adopt();
    return owner;
  }
  function acquire() {
    // During handoff everyone waits on the same promise, in arrival order.
    if (owner && !startup) return Promise.resolve(owner);
    if (!startup) {
      report("starting", "Starting the desktop…", notices.starting);
      startup = start(signal)
        .then(async (agent) => {
          if (!live() || agent.signal.aborted || (await transfer()) !== agent)
            throw Error("Desktop changed");
          report("ready", undefined, notices.ready);
          return agent;
        })
        .catch(() => {
          report("error", "Desktop startup failed.", notices.startupFailed);
        })
        .finally(() => {
          startup = undefined;
        });
    }
    return startup;
  }
  function enqueue(action) {
    if (queued >= 8) return report("busy", "Desktop queue full.", notices.busy);
    queued++;
    const next = work.then(action).finally(() => {
      queued--;
    });
    // Each caller observes its own failure without poisoning the next task.
    work = next.catch(() => {});
    return next;
  }
  async function runTask(agent, id, task, issued) {
    if (!live() || agent !== owner) return;
    // A stop can be in flight or unconfirmed. Never proceed under the
    // assumption that a failed stop made the desktop private.
    const view = await presentation();
    if (!live() || agent !== owner) return;
    if (
      view.error ||
      !["idle", "sharing"].includes(view.state) ||
      (!canShare(issued) && view.state !== "idle")
    )
      return report(
        "error",
        "Presentation state uncertain.",
        notices.taskFailed,
      );
    report("working", "Freefall is working on the desktop.");
    const result = await agent
      .execute({ id, issued, task, sharing: view.state === "sharing" }, signal)
      .catch(() => null);
    if (!live() || agent !== owner) return;
    if (result?.status === "done" && result.actions > 0)
      report("ready", "Freefall finished the desktop task.", notices.done);
    else if (result?.status === "busy")
      report("busy", "This request didn’t run.", notices.busy);
    else {
      const reason =
        result?.status === "blocked"
          ? "Freefall blocked an input."
          : result?.status === "timeout"
            ? "Freefall timed out."
            : !result
              ? "No desktop response."
              : "Could not verify the desktop task.";
      const count = result?.actions;
      const detail =
        Number.isSafeInteger(count) && count >= 0
          ? ` ${count} desktop action${count === 1 ? "" : "s"} recorded.`
          : "";
      report("error", reason + detail, notices.taskFailed);
    }
  }
  async function dispatch({ tool, task }, event, id, issued, previous) {
    if (tool === "leave") return callTool(tool);
    if (tool === "stop_sharing") {
      const stopped = await callTool(tool);
      if (stopped) report("ready", undefined, notices.stopped);
      else
        report(
          "error",
          "Could not confirm sharing stopped.",
          notices.stopFailed,
        );
      return;
    }
    if (tool === "cancel_pending" || tool === "replace_pending") {
      // A correction targets only the work outstanding when it was spoken.
      if (!waiting.delete(previous))
        return report("error", "Task already changed.", notices.taskFailed);
      shares.delete(previous);
      if (tool === "cancel_pending")
        return report("starting", undefined, notices.canceled);
    }
    const share =
      (tool === "share_screen" || tool === "share_and_task") &&
      canShare(issued);
    if (!share && !task && tool !== "start_desktop") return;
    if (owner && tool === "start_desktop") return notify(notices.ready);
    if (waiting.size >= 8)
      return report("busy", "Desktop queue full.", notices.busy);
    if (share) shares.set(id, issued);
    const cold = !owner;
    if (task && cold) waiting.add(id);
    try {
      const agent = await acquire();
      if (task && cold && !waiting.delete(id)) return;
      if (!live() || !agent || owner !== agent) return;
      if (!task && !share) return;
      // Reserve the place before waiting for permission or video. A later
      // request must not act on a desktop the first one hasn't prepared yet.
      await enqueue(async () => {
        if (!live() || owner !== agent) return;
        if (share && cold && canShare(issued) && !sharing()) {
          // The meeting AI may ask for a presentation before a desktop exists.
          // Only the active desktop agent can call it after handoff. A later
          // decision cannot expand the original request or restore a revoked grant.
          const grant = await agent
            .decide(
              {
                ...event,
                context: { sharing: false, starting: false, pending: false },
              },
              signal,
            )
            .catch(() => null);
          if (!live() || owner !== agent) return;
          if (
            canShare(issued) &&
            (grant?.tool !== tool ||
              grant.task !== task ||
              Object.keys(grant).length !== (task ? 2 : 1))
          )
            return report(
              "error",
              "Presentation not confirmed.",
              notices.shareFailed,
            );
        }
        if (share && canShare(issued)) {
          const confirmed = await callTool(
            "share_screen",
            agent.signal,
            issued,
          );
          if (!live() || owner !== agent) return;
          if (confirmed && sharing())
            report("ready", undefined, notices.sharing);
          else if (canShare(issued) || (await presentation()).error)
            return report(
              "error",
              "Could not confirm sharing.",
              notices.shareFailed,
            );
        }
        shares.delete(id);
        if (task) return runTask(agent, id, task, issued);
      });
    } finally {
      shares.delete(id);
      waiting.delete(id);
    }
  }
  return {
    turn: () => turn(signal),
    // Only Meet audio changes the status of the continuous Meet stream.
    async transcribe(wav, source = "speech") {
      adopt();
      const agent = owner;
      if (!live() || !agent) return;
      const result = await agent
        .transcribe(wav, signal, source)
        .catch(() => null);
      if (!live() || agent !== owner) return;
      if (
        typeof result?.language !== "string" ||
        !Array.isArray(result.segments) ||
        !result.segments.every(
          (s) =>
            Number.isFinite(s?.start) &&
            Number.isFinite(s.end) &&
            s.start >= 0 &&
            s.end >= s.start &&
            typeof s.text === "string",
        )
      ) {
        if (source === "speech") audioSource = "listener";
        return;
      }
      if (source === "speech" && result.segments.some((s) => s.text.trim())) {
        audioSource = "desktop";
        batches++;
      }
      return result;
    },
    get status() {
      if (!live()) return { state: "off", owner: "none" };
      adopt();
      return {
        ...status,
        ...(ignoredVoice && { ignoredVoice }),
        owner: owner ? "desktop" : "meeting",
        audio: {
          source: owner ? audioSource : "listener",
          batches: owner ? batches : 0,
        },
        sharePending: [...shares.values()].some(canShare),
      };
    },
    async forward(source, text, issued = Date.now(), id = crypto.randomUUID()) {
      if (!live() || seen.has(id)) return;
      seen.add(id);
      if (seen.size > 256) seen.delete(seen.values().next().value);
      if (decisions.size >= 32)
        return report("busy", "Event queue full.", notices.busy);
      try {
        if (!owner && desktop()) await transfer();
        if (!live()) return;
        const before = version;
        const control = turn(signal);
        const previous = [...waiting].at(-1);
        const event = {
          source,
          text,
          context: {
            sharing: sharing(),
            starting: !!startup,
            pending: !!previous,
          },
        };
        const cancel = control ? AbortSignal.any([control, signal]) : signal;
        // Interpret concurrently, but admit GUI work in input order even
        // when a later model response wins the race. Controls bypass this.
        const earlier = [...decisions];
        const decision = Promise.withResolvers();
        decisions.add(decision.promise);
        let reply;
        try {
          reply = await (owner?.decide ?? meeting)(event, cancel);
          if (
            earlier.length &&
            ["share_screen", "share_and_task", "desktop_task"].includes(
              reply?.tool,
            )
          )
            await Promise.all(earlier);
        } finally {
          decisions.delete(decision.promise);
          decision.resolve();
        }
        if (!live() || cancel.aborted || before !== version) return;
        const size = Object.keys(reply).length;
        if (!size) {
          // The recorder can match this acknowledgement even while an
          // earlier task continues to update the shared desktop status.
          if (source !== "admin_voice") return;
          ignoredVoice = id;
          if (!queued && !startup)
            report("ready", "I couldn't identify an action in the recording.");
          return;
        }
        const { tool, task } = reply;
        if (
          (size === 1 &&
            [
              "start_desktop",
              "share_screen",
              "stop_sharing",
              "leave",
              "cancel_pending",
            ].includes(tool)) ||
          (size === 2 &&
            ["desktop_task", "share_and_task", "replace_pending"].includes(
              tool,
            ) &&
            typeof task === "string" &&
            task.trim() &&
            text.trimEnd().endsWith(task))
        )
          return await dispatch(reply, event, id, issued, previous);
        if (reply.status === "busy")
          return report("busy", "Request did not run.", notices.busy);
        if (reply.status === "unconfigured")
          return report(
            "unconfigured",
            "Freefall needs a vision model and API key.",
            notices.unavailable,
          );
        report(
          "error",
          "Could not interpret the request.",
          notices.unavailable,
        );
      } catch {
        // Transport failure may concern ordinary speech. Keep the diagnostic
        // in admin instead of sending a chat message on every utterance.
        report("error", "Could not reach the active AI.");
      }
    },
    close() {
      session.abort();
      owner = undefined;
      waiting.clear();
      shares.clear();
    },
  };
}
