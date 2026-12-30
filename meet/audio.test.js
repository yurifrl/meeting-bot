import { expect, mock, spyOn, test } from "bun:test";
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

function monitorProbe(spawn, stdout) {
  const done = Promise.withResolvers();
  let output;
  const child = {
    stdout:
      stdout ??
      new ReadableStream({
        start(stream) {
          output = stream;
        },
      }),
    exitCode: null,
    exited: done.promise,
    kill: mock(() => exit(0)),
  };
  function exit(code) {
    child.exitCode = code;
    done.resolve(code);
  }
  spawn.mockReturnValueOnce(child);
  return { child, output, exit };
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

test("a cold node can take more than five seconds to expose the speaker", async () => {
  const { spawn } = pulseProbe();
  const time = spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(6500);
  try {
    const speaker = await startSpeaker(undefined, spawn);
    await speaker.close();
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    time.mockRestore();
  }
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

test.each(["before", "during"])(
  "a speaker exit %s capture reports only the speaker failure",
  async (when) => {
    const { daemon, spawn, exit } = pulseProbe();
    const exited = mock();
    const speaker = await startSpeaker(exited, spawn);
    const failed = mock();
    const monitor = when === "during" ? monitorProbe(spawn) : null;
    if (monitor) speaker.capture(failed);
    try {
      daemon.exitCode = 1;
      exit.resolve(1);
      if (monitor) monitor.output.close();
      else expect(speaker.capture(failed)).toBeUndefined();
      await Bun.sleep(0);
      expect(exited).toHaveBeenCalledTimes(1);
      expect(failed).not.toHaveBeenCalled();
    } finally {
      await speaker.close();
    }
    expect(daemon.kill).not.toHaveBeenCalled();
  },
);

test("monitor launch failure is reported once without exposing private errors or stopping playback", async () => {
  const { spawn, daemon } = pulseProbe();
  const failed = mock();
  const speaker = await startSpeaker(undefined, spawn);
  spawn.mockImplementationOnce(() => {
    throw Error("private details");
  });
  try {
    expect(speaker.capture(failed)).toBeUndefined();
    expect(speaker.capture(failed)).toBeUndefined();
    expect(failed.mock.calls).toEqual([[]]);
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(daemon.kill).not.toHaveBeenCalled();
  } finally {
    await speaker.close();
  }
});

test.each([0, 1])(
  "unexpected monitor exit %i signals once and preserves buffered PCM",
  async (code) => {
    const { spawn } = pulseProbe();
    const speaker = await startSpeaker(undefined, spawn);
    const { child, output, exit } = monitorProbe(spawn);
    const failed = mock();
    const read = speaker.capture(failed);
    try {
      output.enqueue(Buffer.from([1, 2, 3]));
      exit(code);
      await child.exited;
      expect(failed.mock.calls).toEqual([[]]);
    } finally {
      output.close();
      await speaker.close();
    }
    expect(await read()).toEqual(Buffer.from([1, 2]));
    expect(await read()).toHaveLength(0);
    expect(child.kill).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(1);
  },
);

test.each(["error", "EOF"])(
  "unexpected monitor stream %s stops only the recorder",
  async (failure) => {
    const { spawn, daemon } = pulseProbe();
    const speaker = await startSpeaker(undefined, spawn);
    const { child, output } = monitorProbe(spawn);
    const failed = mock();
    speaker.capture(failed);
    try {
      if (failure === "error") output.error(Error("private details"));
      else output.close();
      await Bun.sleep(0);
      expect(failed.mock.calls).toEqual([[]]);
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(daemon.kill).not.toHaveBeenCalled();
    } finally {
      await speaker.close();
    }
    expect(child.kill).toHaveBeenCalledTimes(1);
  },
);

test("a recorder that never delivers a sample fails without blocking Meet polls", async () => {
  const { spawn } = pulseProbe();
  const speaker = await startSpeaker(undefined, spawn);
  const { child, output } = monitorProbe(spawn);
  const failed = mock();
  let now = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const read = speaker.capture(failed);
    expect(await read()).toHaveLength(0);
    expect(failed).not.toHaveBeenCalled();
    now = 6000;
    expect(await read()).toHaveLength(0);
    expect(failed.mock.calls).toEqual([[]]);
    expect(child.kill).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
    output.close();
    await speaker.close();
  }
});

test("silent PCM and concurrent final drains are healthy", async () => {
  const { spawn } = pulseProbe();
  const speaker = await startSpeaker(undefined, spawn);
  const { child, output } = monitorProbe(spawn);
  const failed = mock();
  let now = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const read = speaker.capture(failed);
  try {
    for (now = 2000; now <= 8000; now += 2000) {
      output.enqueue(Buffer.alloc(8));
      await Bun.sleep(0);
      expect(await read()).toEqual(Buffer.alloc(8));
    }
    expect(await read()).toHaveLength(0);
  } finally {
    clock.mockRestore();
    const closing = Promise.all([read(true), speaker.close()]);
    output.close();
    await closing;
  }
  expect(failed).not.toHaveBeenCalled();
  expect(child.kill).toHaveBeenCalledTimes(1);
  expect(existsSync(speaker.env.HOME)).toBe(false);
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
  const { child } = monitorProbe(spawn, chunks());
  const failed = mock();
  try {
    expect(spawn).toHaveBeenCalledTimes(2);
    const read = speaker.capture(failed);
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
  expect(child.kill).toHaveBeenCalledTimes(1);
  expect(failed).not.toHaveBeenCalled();
});

test("delayed Meet polls drain through their own timestamps and the final poll takes the rest", async () => {
  const { spawn } = pulseProbe();
  const speaker = await startSpeaker(undefined, spawn);
  const { output } = monitorProbe(spawn);
  const failed = mock();
  const gap = mock();
  let now = 1000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const read = speaker.capture(failed);
  let tail;
  try {
    // The second sample group starts with a byte split across pipe reads.
    output.enqueue(Buffer.concat([Buffer.alloc(64, 1), Buffer.from([2])]));
    await Bun.sleep(0);
    now = 1004;
    output.enqueue(Buffer.concat([Buffer.alloc(63, 2), Buffer.alloc(64, 3)]));
    await Bun.sleep(0);
    now = 5000;
    expect(await read(false, 999, gap)).toEqual(Buffer.alloc(32, 1));
    expect(await read(false, 1002, gap)).toEqual(
      Buffer.concat([Buffer.alloc(32, 1), Buffer.alloc(64, 2)]),
    );
    expect(await read(false, 1002, gap)).toHaveLength(0);
    expect(await read(false, 1003, gap)).toEqual(Buffer.alloc(32, 3));
  } finally {
    clock.mockRestore();
    tail = read(true, 1003, gap);
    output.close();
    await speaker.close();
  }
  expect(await tail).toEqual(Buffer.alloc(32, 3));
  expect(gap).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
});

test("slow polls retain 20.48 seconds and signal a gap only when retained audio drains", async () => {
  const { spawn, daemon } = pulseProbe();
  const speaker = await startSpeaker(undefined, spawn);
  const data = Buffer.alloc(655365);
  data.writeInt16LE(1234, 4);
  const { child } = monitorProbe(spawn, [Buffer.alloc(2), data]);
  const failed = mock();
  const gap = mock();
  const clock = spyOn(Date, "now").mockReturnValue(30000);
  const read = speaker.capture(failed);
  try {
    await speaker.close();
    expect(await read(false, 9520, gap)).toHaveLength(0);
    expect(gap).not.toHaveBeenCalled();
    const first = await read(false, 9521, gap);
    expect(first).toHaveLength(32);
    expect(first.readInt16LE()).toBe(1234);
    expect(gap).toHaveBeenCalledTimes(1);
    expect(await read(true, 9521, gap)).toHaveLength(655360 - 32);
    expect(gap).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
  expect(child.kill).toHaveBeenCalledTimes(1);
  expect(failed).not.toHaveBeenCalled();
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
      const failed = mock();
      const recording = first.capture(failed);
      const isolated = second.capture(failed);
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
      expect(failed).not.toHaveBeenCalled();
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
