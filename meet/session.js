import { login } from "./login.js";
import { aloneTimer } from "./alone.js";
import { readChat } from "./chat.js";
import { leaveMeeting, receive } from "./tools.js";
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
  const alone = aloneTimer(env);
  const poll = async (stop) => {
    const chat =
      !stop && s.admitted
        ? `if (!result.done) { try { result.requests = (${readChat})(); } catch {} }`
        : "";
    const expression = `(() => {
      if (location.origin !== 'https://meet.google.com' || location.pathname !== '/${code}' || !window.folioPoll)
        return {state:'Waiting for Meet',done:${!!s.admitted}};
      // A new document must never click Join again on behalf of a departed bot.
      if (${!!s.admitted} && !window.folioPoll.active)
        return {state:'Disconnected',done:true};
      const result = window.folioPoll(${stop});
      window.folioPoll.active = true;
      ${chat}
      return result;
    })()`;
    const {
      state,
      chunks = [],
      done,
      authFailed,
      otherParticipants,
      requests = [],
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
    if (!stop && !done && s.admitted) {
      if (alone(otherParticipants))
        leaveMeeting(s, "Left Meet after being alone");
      for (const request of requests) void receive(s, request);
      if (s.presentation?.status.state === "sharing" && !s.checkingShare) {
        s.checkingShare = s.presentation.refresh().finally(() => {
          s.checkingShare = null;
        });
      }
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
      if (!s.stopped) await Bun.sleep(750);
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
    s.stopped = true;
    s.freefall?.close();
    await Promise.all([
      s.presentation?.close(),
      browser("close").catch(() => {
        s.errors.meet = "Could not confirm Meet browser shutdown";
      }),
      speech.end(),
    ]);
    s.state = "Disconnected";
    s.admitted = false;
    s.finished = true;
  }
}
