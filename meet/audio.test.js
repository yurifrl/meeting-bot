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

test("capture reads only this speaker, carries split samples and drains each byte once", async () => {
  const { spawn } = pulseProbe();
  const speaker = await startSpeaker(undefined, spawn);
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  async function* chunks() {
    yield Buffer.from([1, 2, 3]);
    ready.resolve();
    await resume.promise;
    yield Buffer.from([4, 5, 6]);
  }
  const kill = mock();
  spawn.mockReturnValueOnce({
    stdout: chunks(),
    exitCode: null,
    exited: Promise.resolve(),
    kill,
  });
  try {
    expect(spawn).toHaveBeenCalledTimes(2);
    const read = speaker.capture();
    expect(speaker.capture()).toBe(read);
    const [args, { env }] = spawn.mock.calls[2];
    expect(args).toEqual([
      "parec",
      "--device=folio.monitor",
      "--raw",
      "--format=s16le",
      "--rate=16000",
      "--channels=1",
      "--latency-msec=100",
    ]);
    expect(env).toBe(speaker.env);
    await ready.promise;
    expect(await read()).toEqual(Buffer.from([1, 2]));
    expect(await read()).toHaveLength(0);
    resume.resolve();
    expect(await read(true)).toEqual(Buffer.from([3, 4, 5, 6]));
    expect(await read(true)).toHaveLength(0);
  } finally {
    resume.resolve();
    await speaker.close();
  }
  expect(kill).toHaveBeenCalledTimes(1);
});

test("slow polls retain only five seconds of aligned playback and teardown stops parec", async () => {
  const { spawn, daemon } = pulseProbe();
  const speaker = await startSpeaker(undefined, spawn);
  const kill = mock();
  const data = Buffer.alloc(160005);
  data.writeInt16LE(1234, 4);
  spawn.mockReturnValueOnce({
    stdout: [data],
    exitCode: null,
    exited: Promise.resolve(),
    kill,
  });
  const read = speaker.capture();
  await speaker.close();
  const tail = await read();
  expect(tail).toHaveLength(160000);
  expect(tail.readInt16LE()).toBe(1234);
  expect(kill).toHaveBeenCalledTimes(1);
  expect(daemon.kill).toHaveBeenCalledTimes(1);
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
      const recording = first.capture();
      const isolated = second.capture();
      await Bun.sleep(400);
      const player = Bun.spawn(
        [
          "pacat",
          "--playback",
          "--raw",
          "--format=s16le",
          "--rate=16000",
          "--channels=1",
          "--latency-msec=100",
        ],
        {
          env: first.env,
          stdin: new Blob([Buffer.alloc(24000, 25)]),
          timeout: 5000,
        },
      );
      expect(await player.exited).toBe(0);
      await Bun.sleep(300);
      const audio = await recording(true);
      const silence = await isolated(true);
      expect(audio.some((byte) => byte !== 0)).toBe(true);
      expect(silence.length).toBeGreaterThan(0);
      expect(silence.every((byte) => byte === 0)).toBe(true);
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
