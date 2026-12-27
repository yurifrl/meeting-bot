import { expect, mock, test } from "bun:test";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { startSpeaker } from "./audio.js";

function pulseProbe(sink = "folio") {
  const exit = Promise.withResolvers();
  const daemon = {
    exitCode: null,
    exited: exit.promise,
    kill: mock(() => exit.resolve(0)),
  };
  const spawn = mock(([cmd], { env }) => {
    if (cmd === "pulseaudio") {
      writeFileSync(env.PULSE_RUNTIME_PATH + "/native", "");
      return daemon;
    }
    if (cmd !== "pactl") throw Error("Unexpected command");
    return { stdout: sink + "\n", exited: Promise.resolve(0) };
  });
  return { daemon, spawn, exit };
}

test("a private speaker has no hardware discovery or server secrets", async () => {
  const { daemon, spawn } = pulseProbe();
  const exited = mock();
  const speaker = await startSpeaker(exited, spawn);
  const { env } = speaker;
  try {
    const [[args, options], [probe, client]] = spawn.mock.calls;
    expect(args).toContain("-n");
    expect(args).toContain("--daemonize=no");
    expect(args).toContain("--exit-idle-time=-1");
    expect(args).toContain(
      "module-null-sink sink_name=folio rate=48000 channels=2",
    );
    expect(args).toContain(
      "module-native-protocol-unix socket=" +
        env.HOME +
        "/native auth-cookie=" +
        env.PULSE_COOKIE,
    );
    expect(Object.keys(options.env).sort()).toEqual([
      "HOME",
      "PATH",
      "PULSE_COOKIE",
      "PULSE_RUNTIME_PATH",
      "PULSE_STATE_PATH",
      "XDG_RUNTIME_DIR",
    ]);
    expect(env.PULSE_SERVER).toBe("unix:" + env.HOME + "/native");
    expect(probe).toEqual(["pactl", "get-default-sink"]);
    expect(client.env).toEqual(env);
    expect(env.PULSE_SINK).toBe("folio");
    for (const path of [env.PULSE_RUNTIME_PATH, env.PULSE_STATE_PATH])
      expect(statSync(path).mode & 0o777).toBe(0o700);
  } finally {
    await Promise.all([speaker.close(), speaker.close()]);
  }
  expect(daemon.kill).toHaveBeenCalledTimes(1);
  expect(exited).not.toHaveBeenCalled();
  expect(existsSync(env.HOME)).toBe(false);
});

test("an unexpected default device aborts startup and cleans up", async () => {
  const { daemon, spawn } = pulseProbe("other");
  await expect(startSpeaker(undefined, spawn)).rejects.toThrow("Meet speaker");
  expect(daemon.kill).toHaveBeenCalledTimes(1);
  expect(existsSync(spawn.mock.calls[0][1].env.HOME)).toBe(false);
});

test("a failed launch removes its directory without leaking process errors", async () => {
  const spawn = mock(() => {
    throw Error("private details");
  });
  await expect(startSpeaker(undefined, spawn)).rejects.toThrow(
    "Could not start the Meet speaker.",
  );
  expect(existsSync(spawn.mock.calls[0][1].env.HOME)).toBe(false);
});

test("an unexpected speaker exit signals just its meeting", async () => {
  const { daemon, spawn, exit } = pulseProbe();
  const exited = mock();
  const speaker = await startSpeaker(exited, spawn);
  try {
    daemon.exitCode = 1;
    exit.resolve(1);
    await daemon.exited;
    expect(exited).toHaveBeenCalledTimes(1);
  } finally {
    await speaker.close();
  }
  expect(daemon.kill).not.toHaveBeenCalled();
});

// The studio image runs this test on both supported Linux architectures.
test.if(process.platform === "linux" && !!Bun.which("pulseaudio"))(
  "simultaneous Meet speakers serve independent output-only devices",
  async () => {
    const first = await startSpeaker();
    let second;
    try {
      second = await startSpeaker();
      expect(first.env.PULSE_SERVER).not.toBe(second.env.PULSE_SERVER);
      await first.close();
      const list = (kind) => {
        const result = Bun.spawnSync(["pactl", "list", "short", kind], {
          env: second.env,
          timeout: 2000,
        });
        expect(result.exitCode).toBe(0);
        return result.stdout.toString().trim().split("\n");
      };
      const sinks = list("sinks");
      expect(sinks).toHaveLength(1);
      expect(sinks[0]).toMatch(/\tfolio\t.*2ch 48000Hz/);
      expect(list("sources").map((row) => row.split("\t")[1])).toEqual([
        "folio.monitor",
      ]);
    } finally {
      await Promise.all([first.close(), second?.close()]);
    }
  },
  15000,
);
