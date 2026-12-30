import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";

function running(child) {
  return child?.exitCode === null && !child.signalCode;
}

async function terminate(child) {
  if (!running(child)) return;
  const force = setTimeout(() => child.kill("SIGKILL"), 1000);
  try {
    child.kill();
    await child.exited;
  } finally {
    clearTimeout(force);
  }
}

// Give Chromium a playback device even when the pod has no sound hardware.
// A fresh 0700 home also isolates the agent-browser daemon and Pulse cookie.
export async function startSpeaker(onExit, spawn = Bun.spawn) {
  const dir = await mkdtemp("/tmp/folio-audio-");
  const socket = dir + "/native";
  const server = {
    HOME: dir,
    PATH: process.env.PATH,
    XDG_RUNTIME_DIR: dir,
    PULSE_RUNTIME_PATH: dir,
    PULSE_STATE_PATH: dir,
    PULSE_COOKIE: dir + "/cookie",
  };
  const env = {
    ...server,
    PULSE_SERVER: "unix:" + socket,
    PULSE_SINK: "folio",
  };
  const quiet = { stdin: "ignore", stdout: "ignore", stderr: "ignore" };
  let daemon, closing, drain, stopCapture, attempted;
  // Only the admitted session starts recording its own virtual speaker.
  function capture(onFailure) {
    if (closing || attempted || !running(daemon)) return drain;
    attempted = true;
    let recorder;
    try {
      recorder = spawn(
        [
          "parec",
          "--device=folio.monitor",
          "--raw",
          "--format=s16le",
          "--rate=16000",
          "--channels=1",
          "--latency-msec=100",
        ],
        { ...quiet, env, stdout: "pipe" },
      );
    } catch {
      // The browser audio and caption paths remain available.
      onFailure?.();
      return;
    }
    // Match the browser's 20.48s window at 16 kHz, mono signed 16-bit.
    const capacity = 655360;
    const frames = [];
    let pending = 0;
    let partial = Buffer.alloc(0);
    let lost = false;
    let lastSample = Date.now();
    let stopping;
    function take(bytes) {
      const frame = frames[0];
      const pcm = frame.pcm.subarray(0, bytes);
      pending -= bytes;
      if (bytes === frame.pcm.length) frames.shift();
      else frame.pcm = frame.pcm.subarray(bytes);
      return pcm;
    }
    function failed() {
      if (stopping || closing) return;
      // Exit and pipe closure can race. The final drain joins this same stop.
      void stopCapture().catch(() => {});
      if (running(daemon)) onFailure?.();
    }
    const reading = (async () => {
      for await (const chunk of recorder.stdout) {
        const data = partial.length ? Buffer.concat([partial, chunk]) : chunk;
        const bytes = data.length & ~1;
        partial = Buffer.from(data.subarray(bytes));
        if (!bytes) continue;
        lastSample = Date.now();
        frames.push({ pcm: data.subarray(0, bytes), end: lastSample });
        pending += bytes;
        while (pending > capacity) {
          lost = true;
          take(Math.min(pending - capacity, frames[0].pcm.length));
        }
      }
    })().then(failed, failed);
    stopCapture = () => (stopping ??= terminate(recorder).then(() => reading));
    recorder.exited.then(failed, failed);
    drain = async (final = false, capturedAt, onGap) => {
      if (final) await stopCapture();
      // The null sink delivers PCM even during silence. A missing stream
      // must not hide a failed recorder or delay the Meet polling loop.
      else if (!pending && Date.now() - lastSample >= 5000) failed();
      // A retried Meet poll can return an older browser timestamp. Estimate
      // the split at 16 samples/ms and leave newer PCM for subsequent polls.
      const cutoff = !final && Number.isFinite(capturedAt) ? capturedAt : Infinity;
      const chunks = [];
      while (frames.length) {
        const { pcm, end } = frames[0];
        const keep = Math.ceil(Math.max(0, end - cutoff) * 16) * 2;
        if (keep >= pcm.length) break;
        chunks.push(take(pcm.length - keep));
        if (keep) break;
      }
      const pcm = Buffer.concat(chunks);
      if (lost && pcm.length) {
        lost = false;
        onGap?.();
      }
      return pcm;
    };
    return drain;
  }
  async function dispose() {
    try {
      await stopCapture?.();
    } finally {
      try {
        await terminate(daemon);
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
  const close = () => (closing ??= dispose());
  try {
    // -n skips the default device discovery and microphone modules.
    daemon = spawn(
      [
        "pulseaudio",
        "-n",
        "--daemonize=no",
        "--exit-idle-time=-1",
        "--use-pid-file=no",
        "-L",
        "module-null-sink sink_name=folio rate=48000 channels=2",
        "-L",
        "module-native-protocol-unix socket=" +
          socket +
          " auth-cookie=" +
          server.PULSE_COOKIE,
      ],
      { ...quiet, env: server },
    );
    // Pulling the first PulseAudio pages from a cold node can exceed five
    // seconds. Probe immediately and leave room for a slow first start.
    const deadline = Date.now() + 15000;
    while (running(daemon) && Date.now() < deadline) {
      if (existsSync(socket)) {
        const probe = spawn(["pactl", "get-default-sink"], {
          ...quiet,
          env,
          stdout: "pipe",
          timeout: 3000,
        });
        const sink = await new Response(probe.stdout).text();
        if ((await probe.exited) === 0) {
          if (sink.trim() !== "folio" || !running(daemon)) break;
          daemon.exited.then(() => {
            if (!closing) onExit?.();
          });
          return { env, capture, close };
        }
      }
      await Bun.sleep(50);
    }
  } catch {
    // Keep startup errors independent of the underlying process environment.
  }
  await close();
  throw Error("Could not start the Meet speaker.");
}
