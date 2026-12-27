import { login } from "./login.js";
import { aloneTimer } from "./alone.js";
import { readChat } from "./chat.js";
import { readCaptions } from "./captions.js";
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

function audible(pcm) {
  for (let i = 0; i < pcm.length; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) > 32) return true;
  }
  return false;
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
  let readMonitor;
  const canCaption = typeof speech.caption === "function";
  let audioUntil = -Infinity;
  let lastCaptionAt = -1;
  const poll = async (stop) => {
    const chat =
      !stop && s.admitted
        ? `if (!result.done) { try { result.requests = (${readChat})(); } catch {} }`
        : "";
    const readSpeech =
      s.admitted && canCaption
        ? `try { result.captions = (${readCaptions})(${stop} || !!result.done); } catch {}`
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
      ${readSpeech}
      return result;
    })()`;
    const {
      state,
      chunks = [],
      done,
      authFailed,
      otherParticipants,
      requests = [],
      captions = [],
    } = await evaluate(expression);
    s.otherParticipants = otherParticipants;
    if (authFailed) {
      s.errors.meet =
        "Meet requires a signed-in account. Guest access disabled.";
      return true;
    }
    s.state = state;
    const elapsed = Date.now() - s.start;
    const frames = chunks.map((chunk) => {
      const pcm = Buffer.from(chunk, "base64");
      if (pcm.length !== 8192) throw Error("Invalid audio");
      return pcm;
    });
    // Drain both sources on each poll so a second copy cannot spill into
    // the next interval. Prefer incoming WebRTC speech over speaker playback.
    const monitor = await readMonitor?.(stop || !!done);
    const direct = frames.some(audible);
    const playback = !direct && monitor?.length && audible(monitor);
    // Keep the caption cursor moving during speech, discarding overlap.
    // Allow a full Whisper batch plus a poll to drain before falling back.
    if (state === "Transcribing" || direct || playback)
      audioUntil = elapsed + 6000;
    const useAudio = !canCaption || elapsed < audioUntil;
    if (useAudio && !done && s.admitted && elapsed < audioUntil)
      s.state = "Transcribing";
    if (playback || (useAudio && !frames.length && monitor?.length)) {
      speech.push({
        who: "Google Meet",
        pcm: monitor,
        at: Math.max(0, Math.round(elapsed - monitor.length / 32)),
      });
    } else if (useAudio) {
      let at = elapsed - frames.length * 256;
      for (const pcm of frames) {
        speech.push({ who: "Google Meet", pcm, at: Math.max(0, at) });
        at += 256;
      }
    } else if (s.admitted) {
      if (done) s.admitted = false;
      for (const [i, line] of captions.entries()) {
        const { speaker, text } = line;
        // Preserve reading order when several rows settle in one poll.
        lastCaptionAt = Math.max(
          lastCaptionAt + 1,
          elapsed - captions.length + i + 1,
        );
        await speech.caption({ speaker, text, at: lastCaptionAt });
      }
      if (lastCaptionAt >= 0 && !done) s.state = "Transcribing · Meet captions";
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
        !s.admitted &&
        !s.stopped &&
        [
          "Transcribing",
          "Joined · waiting for audio",
          "Enable audio in Chrome",
        ].includes(s.state)
      ) {
        s.admitted = true;
        readMonitor = s.speaker?.capture();
      }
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
