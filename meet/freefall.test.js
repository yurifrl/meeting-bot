import { expect, mock, spyOn, test } from "bun:test";
import { desktopBridge, meetingAI, notices } from "./freefall.js";
import { presentationController } from "./presentation.js";
import { runTool } from "./tools.js";
import { transcription } from "../stream.js";

const request = { tool: "share_and_task", task: "present and draw a map" };
const words = "@Folio " + request.task;
const context = { sharing: false, starting: false, pending: false };

function setup() {
  let current;
  let control = new AbortController();
  const session = { admitted: true };
  const notify = mock();
  const meeting = mock(async () => ({}));
  const boot = Promise.withResolvers();
  const start = mock(() => boot.promise);
  const driver = {
    live: false,
    start: mock(async () => {
      driver.live = true;
    }),
    stop: mock(async () => {
      driver.live = false;
    }),
    active: mock(async () => driver.live),
  };
  session.presentation = presentationController(driver);
  const bridge = (session.freefall = desktopBridge({
    enabled: () => true,
    meeting,
    desktop: () => current,
    turn: () => control.signal,
    start,
    callTool: (name, signal, issued) => runTool(session, name, signal, issued),
    sharing: () => session.presentation.status.state === "sharing",
    canShare: (issued) => session.presentation.canShare(issued),
    presentation: () => session.presentation.settled(),
    notify,
  }));
  return {
    session,
    bridge,
    notify,
    meeting,
    start,
    driver,
    ready() {
      current = {
        signal: control.signal,
        decide: mock(async () => ({})),
        execute: mock(async () => ({ status: "done", actions: 2 })),
      };
      boot.resolve(current);
      return current;
    },
    revoke(reason) {
      current = undefined;
      control.abort(reason);
      control = new AbortController();
    },
  };
}

test("consecutive voice requests use desktop audio and a lost decoder falls back exactly once", async () => {
  const { bridge, ready, revoke, meeting } = setup();
  const query = mock(async () => ({ count: 1 }));
  const sent = mock();
  const errors = mock();
  let active;
  const speech = transcription("room", errors, sent, query, {
    desktopSpeech: bridge.transcribe,
    authority: () => active?.signal,
  });
  const decoded = (text) => ({
    language: "en",
    segments: [{ text, start: 0, end: 1 }],
  });
  const who = "Google Meet";
  const batch = (at) => {
    speech.push({ who, at, pcm: Buffer.alloc(32000, at / 1000) });
    return speech.flush(who);
  };
  const fallback = spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json(decoded("Fallback")),
  );
  try {
    await batch(0);
    const desktop = ready();
    active = desktop;
    desktop.transcribe = mock()
      .mockResolvedValueOnce(decoded("First"))
      .mockResolvedValueOnce(decoded("Second"))
      .mockRejectedValueOnce(Error("Speech decoder offline"))
      .mockImplementationOnce(async () => {
        revoke("lost");
        return decoded("Stale");
      });
    await batch(1000);
    await batch(2000);
    expect(bridge.status.audio).toEqual({ source: "desktop", batches: 2 });
    expect(fallback).toHaveBeenCalledTimes(1);
    await batch(3000);
    expect(bridge.status.audio.source).toBe("listener");
    await batch(4000);
    await speech.end();
    expect(fallback.mock.calls[1][1].body).toBe(
      desktop.transcribe.mock.calls[2][0],
    );
    expect(fallback.mock.calls[2][1].body).toBe(
      desktop.transcribe.mock.calls[3][0],
    );
    expect(sent.mock.calls).toEqual([
      ["Fallback", 0],
      ["First", 1000],
      ["Second", 2000],
      ["Fallback", 3000],
    ]);
    // Lost desktops can still contribute audio to the transcript. The
    // recovered speech must not issue a command under a different owner.
    expect(query.mock.calls[4].slice(3, 6)).toEqual(["Fallback", "en", 4000]);
    expect(query).toHaveBeenCalledTimes(5);
    expect(errors).not.toHaveBeenCalled();
    expect(meeting).not.toHaveBeenCalled();
    expect(desktop.execute).not.toHaveBeenCalled();
  } finally {
    fallback.mockRestore();
  }
});

test("private admin speech cannot set or clear Meet audio indicators", async () => {
  const { bridge, ready } = setup();
  const desktop = ready();
  const decoded = {
    language: "en",
    segments: [{ start: 0, end: 1, text: "Do this" }],
  };
  desktop.transcribe = mock(async () => decoded);
  const wav = Buffer.alloc(1);
  expect(await bridge.transcribe(wav, "admin_voice")).toEqual(decoded);
  expect(bridge.status.audio).toEqual({ source: "listener", batches: 0 });
  await bridge.transcribe(wav);
  await bridge.transcribe(wav, "admin_voice");
  expect(desktop.transcribe.mock.calls.map((args) => args[2])).toEqual([
    "admin_voice",
    "speech",
    "admin_voice",
  ]);
  desktop.transcribe.mockRejectedValueOnce(Error("Decoder unavailable"));
  expect(await bridge.transcribe(wav, "admin_voice")).toBeUndefined();
  expect(bridge.status.audio).toEqual({ source: "desktop", batches: 1 });
});

test("a follow-up waits for the first desktop request's share grant, presentation and work", async () => {
  const { bridge, ready, meeting, driver } = setup();
  const grant = Promise.withResolvers();
  const starting = Promise.withResolvers();
  const present = Promise.withResolvers();
  meeting
    .mockResolvedValueOnce(request)
    .mockResolvedValueOnce({ tool: "desktop_task", task: "color it red" });
  const first = bridge.forward("chat", words);
  await Promise.resolve();
  const second = bridge.forward("admin_voice", "color it red");
  const agent = ready();
  agent.decide.mockReturnValueOnce(grant.promise);
  driver.start.mockImplementationOnce(async () => {
    starting.resolve();
    await present.promise;
    driver.live = true;
  });
  await Bun.sleep(0);
  expect(agent.decide).toHaveBeenCalledTimes(1);
  expect(agent.execute).not.toHaveBeenCalled();
  grant.resolve(request);
  await starting.promise;
  expect(agent.execute).not.toHaveBeenCalled();
  present.resolve();
  await Promise.all([first, second]);
  expect(
    agent.execute.mock.calls.map(([item]) => [item.task, item.sharing]),
  ).toEqual([
    [request.task, true],
    ["color it red", true],
  ]);
});

test("speech during active desktop work waits in order and both tasks finish once", async () => {
  const { bridge, ready, meeting } = setup();
  const agent = ready();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  agent.execute.mockImplementationOnce(async () => {
    started.resolve();
    return finish.promise;
  });
  agent.decide
    .mockResolvedValueOnce({ tool: "desktop_task", task: "draw" })
    .mockResolvedValueOnce({ tool: "desktop_task", task: "save it" });
  const first = bridge.forward("speech", "Hey Folio, draw");
  await started.promise;
  const next = bridge.forward("speech", "Folio, save it");
  await Bun.sleep(0);
  expect(agent.decide).toHaveBeenCalledTimes(2);
  expect(agent.execute).toHaveBeenCalledTimes(1);
  finish.resolve({ status: "done", actions: 2 });
  await Promise.all([first, next]);
  expect(agent.execute.mock.calls.map(([event]) => event.task)).toEqual([
    "draw",
    "save it",
  ]);
  expect(meeting).not.toHaveBeenCalled();
});

test("a faster follow-up decision waits for the first, but a stop is immediate", async () => {
  const { bridge, ready, driver, session } = setup();
  const agent = ready();
  expect(bridge.status.owner).toBe("desktop");
  expect(await runTool(session, "share_screen")).toBe(true);
  const held = Promise.withResolvers();
  agent.decide
    .mockReturnValueOnce(held.promise)
    .mockResolvedValueOnce({ tool: "desktop_task", task: "save it" })
    .mockResolvedValueOnce({ tool: "stop_sharing" });
  const first = bridge.forward("speech", "Hey Folio, draw");
  const next = bridge.forward("admin_voice", "save it");
  await Bun.sleep(0);
  expect(agent.execute).not.toHaveBeenCalled();
  await bridge.forward("speech", "Folio stop sharing");
  expect(driver.live).toBe(false);
  held.resolve({ tool: "desktop_task", task: "draw" });
  await Promise.all([first, next]);
  expect(agent.execute.mock.calls.map(([event]) => event.task)).toEqual([
    "draw",
    "save it",
  ]);
});

test("cold handoff keeps the request ID and capture time and confirms video before GUI input", async () => {
  const { bridge, meeting, ready, driver, start, notify } = setup();
  expect(bridge.status.owner).toBe("meeting");
  meeting.mockResolvedValueOnce(request);
  const id = crypto.randomUUID();
  const first = bridge.forward("chat", words, 100, id);
  await bridge.forward("chat", words, 100, id);
  expect(start).toHaveBeenCalledTimes(1);
  expect(bridge.status.sharePending).toBe(true);
  expect(bridge.status.owner).toBe("meeting");
  const agent = ready();
  agent.decide.mockResolvedValueOnce(request);
  agent.execute.mockImplementationOnce(async (work) => {
    expect(driver.live).toBe(true);
    expect(work).toEqual({
      id,
      issued: 100,
      task: request.task,
      sharing: true,
    });
    return { status: "done", actions: 1 };
  });
  await first;
  expect(bridge.status.owner).toBe("desktop");
  expect(bridge.status.sharePending).toBe(false);
  expect(agent.decide.mock.calls[0][0]).toEqual({
    source: "chat",
    text: words,
    context,
  });
  expect(agent.execute).toHaveBeenCalledTimes(1);
  expect(driver.start).toHaveBeenCalledTimes(1);
  expect(notify.mock.calls.map((c) => c[0])).toEqual([
    notices.starting,
    notices.ready,
    notices.sharing,
    notices.done,
  ]);
  agent.decide.mockResolvedValueOnce({ tool: "stop_sharing" });
  await bridge.forward("speech", "Folio stop");
  expect(driver.live).toBe(false);
  expect(agent.decide.mock.calls[1][0].context.sharing).toBe(true);
  expect(meeting).toHaveBeenCalledTimes(1);
  expect(bridge.status.owner).toBe("desktop");
});

test("a different response from Freefall cannot grant new permissions on handoff", async () => {
  const { bridge, meeting, ready, driver, notify, session } = setup();
  meeting.mockResolvedValueOnce(request);
  const first = bridge.forward("chat", words);
  await Promise.resolve();
  const agent = ready();
  agent.decide.mockResolvedValueOnce({ tool: "leave" });
  await first;
  expect(session.stopped).toBeUndefined();
  expect(driver.start).not.toHaveBeenCalled();
  expect(agent.execute).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledWith(notices.shareFailed);
});

test("corrections and cancellations during startup supersede only the pending request", async () => {
  for (const tool of ["cancel_pending", "replace_pending"]) {
    const { bridge, meeting, ready, start, driver } = setup();
    meeting
      .mockResolvedValueOnce(request)
      .mockResolvedValueOnce(
        tool === "cancel_pending"
          ? { tool }
          : { tool, task: "draw a tree instead" },
      );
    const first = bridge.forward("chat", words);
    await Promise.resolve();
    const correction = bridge.forward("speech", "Folio draw a tree instead");
    expect(meeting.mock.calls[1][0].context.pending).toBe(true);
    const agent = ready();
    await Promise.all([first, correction]);
    expect(bridge.status.owner).toBe("desktop");
    expect(start).toHaveBeenCalledTimes(1);
    expect(driver.start).not.toHaveBeenCalled();
    expect(agent.execute.mock.calls.map((c) => c[0].task)).toEqual(
      tool === "cancel_pending" ? [] : ["draw a tree instead"],
    );
  }
});

test("an ignored direct recording clears a previous success without a Meet notice", async () => {
  const { bridge, ready, notify } = setup();
  const agent = ready();
  agent.decide.mockResolvedValueOnce({ tool: "desktop_task", task: "Draw" });
  await bridge.forward("admin_voice", "Draw");
  expect(bridge.status.message).toContain("finished");
  await bridge.forward("speech", "ordinary conversation");
  expect(bridge.status.message).toContain("finished");
  await bridge.forward("admin_voice", "Hello");
  expect(bridge.status.message).toContain("couldn't identify an action");
  expect(notify.mock.calls).toEqual([[notices.done]]);
});

test("an earlier task finishing does not acknowledge an ignored voice request", async () => {
  const { bridge, ready } = setup();
  const agent = ready();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  agent.decide.mockResolvedValueOnce({ tool: "desktop_task", task: "Draw" });
  agent.execute.mockImplementationOnce(() => {
    started.resolve();
    return finish.promise;
  });
  const prior = bridge.forward("chat", "Draw");
  await started.promise;
  await bridge.forward("admin_voice", "Hello", Date.now(), "second");
  expect(bridge.status.state).toBe("working");
  expect(bridge.status.ignoredVoice).toBe("second");
  finish.resolve({ status: "done", actions: 1 });
  await prior;
  expect(bridge.status.ignoredVoice).toBe("second");
});

test("the meeting classifier cannot act across an admin off/on switch", async () => {
  const { bridge, meeting, revoke, session } = setup();
  const held = Promise.withResolvers();
  meeting.mockImplementationOnce(() => held.promise);
  const late = bridge.forward("chat", "first");
  revoke("changed");
  held.resolve({ tool: "leave" });
  await late;
  expect(session.stopped).toBeUndefined();
  expect(bridge.status.owner).toBe("meeting");
});

test("a failed stop never lets queued work proceed as if private", async () => {
  const { bridge, driver, ready, session, notify } = setup();
  const agent = ready();
  expect(bridge.status.owner).toBe("desktop");
  expect(await runTool(session, "share_screen")).toBe(true);
  const held = Promise.withResolvers();
  agent.decide.mockImplementationOnce(() => held.promise);
  const first = bridge.forward("chat", words);
  driver.stop.mockRejectedValueOnce(Error("blocked"));
  expect(await runTool(session, "stop_sharing")).toBe(false);
  held.resolve(request);
  await first;
  expect(driver.live).toBe(true);
  expect(agent.execute).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledWith(notices.taskFailed);
});

test("a slow GUI task never delays a stop or leave and cannot report success after leave", async () => {
  const { bridge, ready, driver, session, notify } = setup();
  const agent = ready();
  const running = Promise.withResolvers();
  const done = Promise.withResolvers();
  agent.execute.mockImplementationOnce((work, signal) => {
    running.resolve(signal);
    return done.promise;
  });
  agent.decide
    .mockResolvedValueOnce(request)
    .mockResolvedValueOnce({ tool: "stop_sharing" })
    .mockResolvedValueOnce({ tool: "leave" });
  const pending = bridge.forward("chat", words);
  const signal = await running.promise;
  expect(driver.live).toBe(true);
  await bridge.forward("speech", "Folio, stop");
  expect(driver.live).toBe(false);
  await bridge.forward("chat", "@Folio leave");
  expect(signal.aborted).toBe(true);
  expect(session.stopped).toBe(true);
  done.resolve({ status: "done", actions: 1 });
  await pending;
  expect(notify).not.toHaveBeenCalledWith(notices.done);
  expect(bridge.status.owner).toBe("none");
});

test("a lost desktop returns control, stops the stream and never repeats an uncertain action", async () => {
  const { bridge, ready, driver, revoke, notify, meeting } = setup();
  const agent = ready();
  const running = Promise.withResolvers();
  const done = Promise.withResolvers();
  agent.decide.mockResolvedValueOnce(request);
  agent.execute.mockImplementationOnce(() => {
    running.resolve();
    return done.promise;
  });
  const first = bridge.forward("chat", words, 111, "same");
  await running.promise;
  revoke("lost");
  expect(bridge.status.owner).toBe("meeting");
  await bridge.forward("chat", words, 111, "same");
  await bridge.forward("speech", "a new event");
  expect(meeting).toHaveBeenCalledTimes(1);
  expect(driver.live).toBe(false);
  done.resolve({ status: "done", actions: 1 });
  await first;
  expect(agent.execute).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith(notices.lost);
  expect(notify).not.toHaveBeenCalledWith(notices.done);
});

test("only confirmed GUI actions produce a completion notice", async () => {
  const { bridge, ready, notify } = setup();
  const agent = ready();
  agent.decide.mockResolvedValue({ tool: "desktop_task", task: "draw" });
  for (const result of [
    { status: "done", actions: 0 },
    { status: "blocked", actions: 1 },
    { status: "busy", actions: 0 },
  ]) {
    agent.execute.mockResolvedValueOnce(result);
    await bridge.forward("speech", "Folio, draw");
    if (result.status === "blocked")
      expect(bridge.status.message).toBe(
        "Freefall blocked an input. 1 desktop action recorded.",
      );
  }
  expect(notify.mock.calls.map((c) => c[0])).toEqual([
    notices.taskFailed,
    notices.taskFailed,
    notices.busy,
  ]);
});

test("the meeting AI receives no meeting credentials, identifiers or transcript history", async () => {
  const prior = process.env.FOLIO_MEETING_AI;
  process.env.FOLIO_MEETING_AI =
    "http://folio-meeting-ai.folio-desktops.svc:8080";
  const send = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
  try {
    const event = { source: "chat", text: words, context };
    await meetingAI(event, new AbortController().signal);
    const [url, options] = send.mock.calls[0];
    expect(String(url)).toBe(
      "http://folio-meeting-ai.folio-desktops.svc:8080/events",
    );
    expect(options.headers).toEqual({ "Content-Type": "application/json" });
    expect(options.redirect).toBe("error");
    expect(JSON.parse(options.body)).toEqual(event);
  } finally {
    send.mockRestore();
    if (prior === undefined) delete process.env.FOLIO_MEETING_AI;
    else process.env.FOLIO_MEETING_AI = prior;
  }
});
