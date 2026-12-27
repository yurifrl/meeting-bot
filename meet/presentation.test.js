import { expect, test } from "bun:test";
import { meetingCommand, presentationController } from "./presentation.js";

test("only complete commands addressed to Folio control presentation", () => {
  expect(meetingCommand("@Folio start desktop")).toBe("start_desktop");
  expect(meetingCommand("@Folio iniciar desktop")).toBe("start_desktop");
  expect(meetingCommand("  @FOLIO  share\tscreen ")).toBe("share_screen");
  expect(meetingCommand("@Folio stop sharing")).toBe("stop_sharing");
  expect(meetingCommand("@Folio leave")).toBe("leave");
  expect(meetingCommand("@Folio sair")).toBe("leave");
  expect(meetingCommand("@Folio compartilhar tela")).toBe("share_screen");
  expect(meetingCommand("@Folio parar compartilhamento")).toBe("stop_sharing");
  for (const text of [
    null,
    ["@Folio share screen"],
    "share screen",
    "@FolioBot share screen",
    "@Folio start desktop then share screen",
    "please @Folio share screen",
    "@Folio share screen https://example.org",
    "@Folio share screen\n@Folio stop sharing",
    "@Folio stop sharing!",
  ])
    expect(meetingCommand(text)).toBeNull();
});

function meeting() {
  const calls = [];
  const driver = {
    live: false,
    async start() {
      calls.push("start");
      this.live = true;
    },
    async stop() {
      calls.push("stop");
      this.live = false;
    },
    async active() {
      return this.live;
    },
  };
  return { controller: presentationController(driver), driver, calls };
}

test("repeated commands reuse the existing presentation and stop it once", async () => {
  const { controller, calls } = meeting();
  expect(controller.status).toEqual({ state: "idle", error: null });
  expect((await controller.run("start")).error).toBeTruthy();
  expect((await controller.run("stop_sharing")).state).toBe("idle");
  for (const [name, state] of [
    ["share_screen", "sharing"],
    ["stop_sharing", "idle"],
  ]) {
    const results = await Promise.all([
      controller.run(name),
      controller.run(name),
    ]);
    expect(results.map((s) => s.state)).toEqual([state, state]);
  }
  expect(calls).toEqual(["start", "stop"]);
});

test("stop cancels queued shares and a new share can still start", async () => {
  const { controller, calls } = meeting();
  const states = await Promise.all([
    controller.run("share_screen"),
    controller.run("share_screen"),
    controller.run("stop_sharing"),
    controller.run("share_screen"),
  ]);
  expect(states.map((s) => s.state)).toEqual([
    "idle",
    "idle",
    "idle",
    "sharing",
  ]);
  expect(calls).toEqual(["start"]);
});

test("starting requires a verified track and cleans up partial captures", async () => {
  for (const result of [false, "true", Error("private Meet content")]) {
    const { controller, driver, calls } = meeting();
    driver.start = async () => {
      if (result instanceof Error) throw result;
      driver.live = result;
    };
    const status = await controller.run("share_screen");
    expect(status.state).toBe("error");
    expect(status.error).toBeTruthy();
    expect(status.error).not.toContain("private Meet content");
    expect(calls).toEqual(["stop"]);
  }
});

test("losing the track releases the viewer without automatically sharing again", async () => {
  const { controller, driver, calls } = meeting();
  await controller.run("share_screen");
  driver.live = false;
  expect((await controller.refresh()).state).toBe("idle");
  await controller.refresh();
  expect(calls).toEqual(["start", "stop"]);
  expect((await controller.run("share_screen")).state).toBe("sharing");
});

test("a failed stop remains eligible for cleanup when the meeting ends", async () => {
  const { controller, driver, calls } = meeting();
  await controller.run("share_screen");
  const stop = driver.stop;
  driver.stop = async () => {};
  expect((await controller.run("stop_sharing")).state).toBe("error");
  driver.stop = stop;
  expect(await controller.close()).toEqual({ state: "closed", error: null });
  expect(calls).toEqual(["start", "stop"]);
});

test("verification and cleanup failures disclose no page content", async () => {
  const { controller, driver } = meeting();
  await controller.run("share_screen");
  driver.active = driver.stop = async () => {
    throw Error("private Meet content");
  };
  expect((await controller.refresh()).state).toBe("error");
  const status = await controller.close();
  expect(status.state).toBe("closed");
  expect(status.error).toBeTruthy();
  expect(status.error).not.toContain("private Meet content");
});

test("closing during startup cancels queued shares and releases the track once", async () => {
  const { controller, driver, calls } = meeting();
  const ready = Promise.withResolvers();
  driver.start = async () => {
    calls.push("start");
    await ready.promise;
    driver.live = true;
  };
  const start = controller.run("share_screen");
  await Promise.resolve();
  expect(controller.status.state).toBe("starting");
  const queued = controller.run("share_screen");
  const closing = controller.close();
  ready.resolve();
  for (const result of await Promise.all([
    start,
    queued,
    closing,
    controller.close(),
  ]))
    expect(result.state).toBe("closed");
  expect((await controller.run("share_screen")).state).toBe("closed");
  expect(calls).toEqual(["start", "stop"]);
  expect(driver.live).toBe(false);
});
