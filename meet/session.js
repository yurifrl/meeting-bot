import { login } from "./login.js";
export function meetCode(link) {
  if (typeof link !== "string") return null;
  try {
    const url = new URL(link.trim());
    if (
      url.origin !== "https://meet.google.com" ||
      url.username ||
      url.password
    )
      return null;
    return (
      /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})\/?$/.exec(url.pathname)?.[1] ?? null
    );
  } catch {
    return null;
  }
}

export async function monitor(
  s,
  code,
  browser,
  speech,
  evaluate,
  env = process.env,
) {
  const email = env.GOOGLE_ACCOUNT_1_EMAIL?.trim();
  const password = env.GOOGLE_ACCOUNT_1_PASSWORD;
  if (!email || !password) {
    s.errors.meet =
      "Set GOOGLE_ACCOUNT_1_EMAIL and GOOGLE_ACCOUNT_1_PASSWORD in .env and restart Folio.";
    s.finished = true;
    return;
  }
  const url = "https://meet.google.com/" + code;
  const poll = async (stop) => {
    const expression = `location.origin === 'https://meet.google.com' && location.pathname === '/${code}' && window.folioPoll ? window.folioPoll(${stop}) : {state:'Waiting for Meet'}`;
    const {
      state,
      chunks = [],
      done,
      authFailed,
      otherParticipants,
    } = await evaluate(expression);
    s.otherParticipants = otherParticipants;
    if (authFailed) {
      s.errors.meet =
        "Meet requires a signed-in account. Guest access disabled.";
      return true;
    }
    s.state = state;
    let at = Date.now() - s.start - chunks.length * 256;
    for (const chunk of chunks) {
      const pcm = Buffer.from(chunk, "base64");
      if (pcm.length !== 8192) throw Error("Invalid audio");
      speech.push({ who: "Google Meet", pcm, at: Math.max(0, at) });
      at += 256;
    }
    return done;
  };
  try {
    if (!(await login(s, browser, evaluate, email, password))) {
      if (!s.stopped)
        s.errors.meet ??=
          "Google sign-in failed or requires additional verification.";
      return;
    }
    if (s.stopped) return;
    s.state = "Opening Meet";
    await browser("open", url);
    const deadline = Date.now() + 300000;
    while (!s.stopped && !s.errors.speech) {
      if (await poll(false)) break;
      if (
        [
          "Transcribing",
          "Joined · waiting for audio",
          "Enable audio in Chrome",
        ].includes(s.state)
      )
        s.admitted = true;
      if (!s.admitted && Date.now() > deadline) {
        s.errors.meet = "Admission timed out";
        break;
      }
      await Bun.sleep(750);
    }
    if (s.stopped) await poll(true);
  } catch {
    if (!s.stopped)
      s.errors.meet =
        s.state === "Signing in to Google"
          ? "Google sign-in could not complete."
          : "Meet browser or audio capture failed";
  } finally {
    s.state = "Finishing transcript";
    await Promise.all([
      browser("close").catch(() => {
        s.errors.meet = "Close the Meet window manually";
      }),
      speech.end(),
    ]);
    s.state = "Disconnected";
    s.finished = true;
  }
}
