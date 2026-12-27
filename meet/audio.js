import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";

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
  let daemon, closing;
  async function dispose() {
    try {
      if (daemon?.exitCode === null && !daemon.signalCode) {
        const force = setTimeout(() => daemon.kill("SIGKILL"), 1000);
        try {
          daemon.kill();
          await daemon.exited;
        } finally {
          clearTimeout(force);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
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
    const deadline = Date.now() + 5000;
    while (
      daemon.exitCode === null &&
      !daemon.signalCode &&
      Date.now() < deadline
    ) {
      if (existsSync(socket)) {
        const probe = spawn(["pactl", "get-default-sink"], {
          ...quiet,
          env,
          stdout: "pipe",
          timeout: 1000,
        });
        const sink = await new Response(probe.stdout).text();
        if ((await probe.exited) === 0) {
          if (
            sink.trim() !== "folio" ||
            daemon.exitCode !== null ||
            daemon.signalCode
          )
            break;
          daemon.exited.then(() => {
            if (!closing) onExit?.();
          });
          return { env, close };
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
