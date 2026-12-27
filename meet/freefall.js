// Freefall gets the configured provider key and a single addressed request.
// Never pass the Listener environment, credentials, chat history or audio.
const keys = {
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  gemini: "GEMINI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
};
export function freefallPlanner(env = process.env) {
  const provider = env.FREEFALL_PROVIDER?.trim();
  const vendor = provider?.split(":")[0];
  if (!Object.hasOwn(keys, vendor) || !provider.includes(":")) return null;
  const key = env.FREEFALL_API_KEY || env[keys[vendor]];
  if (!key) return null;
  return async (request, signal) => {
    signal.throwIfAborted();
    const child = Bun.spawn(
      ["/opt/freefall/bin/python", "-B", "meet/planner.py"],
      {
        env: { FREEFALL_PROVIDER: provider, [keys[vendor]]: key },
        stdin: new Blob([JSON.stringify(request)]),
        stdout: "pipe",
        stderr: "ignore",
        timeout: 50000,
        signal,
      },
    );
    const result = await new Response(child.stdout).text();
    if ((await child.exited) !== 0) throw Error("Freefall failed");
    return JSON.parse(result);
  };
}

export function freefallAgent(plan, authorize, enabled = () => true) {
  const session = new AbortController();
  const { signal } = session;
  let status = plan
    ? { state: "ready" }
    : { state: "off", message: "No Freefall model configured" };
  let last = 0;
  return {
    get status() {
      if (!enabled())
        return { state: "off", message: "Freefall is switched off" };
      return status;
    },
    async ask(request) {
      if (
        !plan ||
        !enabled() ||
        signal.aborted ||
        status.state === "working" ||
        Date.now() - last < 5000
      )
        return;
      if (
        typeof request !== "string" ||
        !request.trim() ||
        request.length > 1000
      )
        return;
      last = Date.now();
      status = { state: "working", message: "Freefall is writing…" };
      try {
        const publish = await authorize(signal);
        if (!publish || !enabled()) {
          status = { state: "ready" };
          return;
        }
        const text = await plan(request, signal);
        signal.throwIfAborted();
        if (!enabled()) return;
        await publish(text);
        status = { state: "ready", message: "Freefall opened a document" };
      } catch {
        if (!signal.aborted)
          status = {
            state: "error",
            message:
              "Freefall could not deliver a response. Check the desktop and model settings.",
          };
      } finally {
        if (status.state === "working") status = { state: "ready" };
      }
    },
    close() {
      session.abort();
      status = { state: "off" };
    },
  };
}
