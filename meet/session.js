import { login } from "./login.js";
import { aloneTimer } from "./alone.js";
import { readChat, readChatRow, sendNotice } from "./chat.js";
import { isInvitation } from "./invitation.js";
import { readCaptions } from "./captions.js";
import { notices } from "./freefall.js";
import { leaveMeeting } from "./tools.js";
export function meetCode(link) {
  if (typeof link !== "string") return null;
  try {
    const url = new URL(link.trim());
    // A dial-in link supplies the same room code. Never navigate to it or forward its PIN.
    if (
      url.protocol !== "https:" ||
      (url.host !== "meet.google.com" && url.host !== "tel.meet") ||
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

const admittedStates = [
  "Transcribing",
  "Joined · waiting for audio",
  "Enable audio in Chrome",
];
const approvedNotices = Object.values(notices);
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
  let captionsResumeAt = -Infinity;
  let lastCaptionAt = -1;
  let failure = "Google sign-in could not complete.";
  let navigationFailures = 0;
  const outbox = [];
  let welcomeDue;
  const unconfirmed =
    "Meet did not confirm Folio’s arrival message. Chat requests are paused until it appears.";
  // Only fixed product copy can enter the page. The regular poll owns all
  // browser I/O, so a notification cannot race login, capture or shutdown.
  s.notify = (text) => {
    if (
      !s.admitted ||
      s.stopped ||
      s.finished ||
      !approvedNotices.includes(text)
    )
      return;
    if (outbox.length < 8 && outbox.at(-1)?.text !== text)
      outbox.push({ text, attempts: 6 });
  };
  // Save before dispatch so a reconnect or a second copy of the invitation
  // cannot run the same request twice. Keep writes off the audio poll.
  let chatWrites = Promise.resolve();
  let pending = 0;
  let lastChatAt = -1;
  function recordChat({ event, speaker, body, bot }, at) {
    if (!s.saveChat) return;
    const gap = "Some Meet chat messages could not be saved.";
    if (pending >= 128) {
      s.errors.chat = gap;
      return;
    }
    const ms = Math.max(lastChatAt + 1, at - s.start);
    // A Freefall switch or desktop loss during persistence revokes this
    // request even if automation is back on by the time the write finishes.
    const turn = s.freefall?.turn();
    lastChatAt = ms;
    pending++;
    chatWrites = chatWrites.then(async () => {
      try {
        const saved = await s.saveChat({ event, speaker, body, ms, bot });
        if (
          !saved ||
          bot ||
          s.stopped ||
          !s.admitted ||
          approvedNotices.includes(body.trim())
        )
          return;
        if (isInvitation(body)) s.notify(notices.joined);
        else if (!turn?.aborted) s.forward?.("chat", body, at);
      } catch {
        s.errors.chat = gap;
      } finally {
        pending--;
      }
    });
  }
  const poll = async (stop) => {
    const chat =
      !stop && s.admitted && s.saveChat
        ? `if (!result.done) { try { result.chat = (${readChat})(${readChatRow}, ${JSON.stringify(s.invited ? notices.joined : null)}); result.awaitingWelcome = !!window.folioChat.welcome; } catch {} }`
        : "";
    const readSpeech =
      s.admitted && canCaption
        ? `try { result.captions = (${readCaptions})(${stop} || !!result.done); } catch {}`
        : "";
    const notice = !stop && s.admitted && !s.stopped && outbox[0];
    const notify = notice
      ? `if (!result.done && !result.authFailed && ${JSON.stringify([...admittedStates, "Waiting for incoming audio"])}.includes(result.state)) {
           try {
             result.noticeHandled = (${sendNotice})(${JSON.stringify(notice.text)}, ${notice.attempts === 1});
           } catch { result.noticeHandled = true; }
         }`
      : "";
    const expression = `(() => {
      if (location.origin !== 'https://meet.google.com' || location.pathname !== '/${code}' || !window.folioPoll)
        return {state:'Waiting for Meet',done:${!!s.admitted}};
      // A new document must never click Join again on behalf of a departed bot.
      if (${!!s.admitted} && !window.folioPoll.active)
        return {state:'Disconnected',done:true};
      const result = window.folioPoll(${stop});
      result.capturedAt = Date.now();
      window.folioPoll.active = true;
      ${chat}
      ${readSpeech}
      ${notify}
      return result;
    })()`;
    failure = s.admitted
      ? "Meet browser stopped responding during capture."
      : "Meet browser could not read the admission screen.";
    let sample;
    try {
      sample = await evaluate(expression);
      if (!sample || typeof sample !== "object") throw Error("Invalid poll");
      navigationFailures = 0;
    } catch (error) {
      // Navigation may destroy the pre-join execution context. After
      // admission a poll may have sent a message, so never replay it.
      if (!s.admitted && !stop && ++navigationFailures < 3) return false;
      throw error;
    }
    const {
      state,
      capturedAt = Date.now(),
      chunks = [],
      done,
      authFailed,
      otherParticipants,
      chat: messages = [],
      noticeHandled,
      captions = [],
    } = sample;
    // An exception during click leaves delivery uncertain. Never send twice.
    if (notice && (noticeHandled || --notice.attempts === 0)) outbox.shift();
    if (sample.awaitingWelcome && capturedAt > welcomeDue) {
      s.errors.chat ??= unconfirmed;
    } else if (
      sample.awaitingWelcome === false &&
      s.errors.chat === unconfirmed
    ) {
      delete s.errors.chat;
    }
    s.otherParticipants = otherParticipants;
    if (authFailed) {
      s.errors.meet =
        "Meet requires a signed-in account. Guest access disabled.";
      return true;
    }
    s.state = state;
    if (done && !s.admitted && !stop)
      s.errors.meet = "Meet ended or denied admission before Folio joined.";
    if (!s.admitted && (stop || done || !admittedStates.includes(state)))
      return done;
    const elapsed = capturedAt - s.start;
    failure = "Meet returned an invalid audio frame.";
    const frames = chunks.map((chunk) => {
      const pcm = Buffer.from(chunk, "base64");
      if (pcm.length !== 8192) throw Error("Invalid audio");
      return pcm;
    });
    // Drain both sources on each poll so a second copy cannot spill into
    // the next interval. Prefer incoming WebRTC speech over speaker playback.
    failure = "Meet speaker capture could not read audio.";
    const monitor = await readMonitor?.(stop || !!done);
    failure = "Meet speech processing failed.";
    const direct = frames.some(audible);
    if (direct || (monitor?.length && audible(monitor))) {
      const pcm = direct ? Buffer.concat(frames) : monitor;
      // Keep reading captions but discard overlap with the last audio batch.
      captionsResumeAt = elapsed + 6000;
      if (!done && !stop) s.state = "Transcribing";
      speech.push({
        who: "Google Meet",
        pcm,
        at: Math.max(0, Math.round(elapsed - pcm.length / 32)),
      });
    } else {
      // A muted track may stop producing samples before the current batch
      // fills. Send the partial utterance once and skip silence-only windows.
      speech.flush?.("Google Meet");
      if (state === "Transcribing") s.state = "Joined · waiting for audio";
    }
    if (s.admitted && canCaption && elapsed >= captionsResumeAt) {
      if (done) s.admitted = false;
      for (const [i, line] of captions.entries()) {
        const { speaker, text, capturedAt } = line;
        // Preserve reading order when several rows settle in one poll.
        lastCaptionAt = Math.max(
          lastCaptionAt + 1,
          elapsed - captions.length + i + 1,
        );
        // Captions use the same ordered write queue as Whisper. A retry must
        // not hold up capture, chat, or departure. speech.end() drains it.
        speech.caption({
          speaker,
          text,
          at: lastCaptionAt,
          capturedAt: capturedAt - s.start,
        });
      }
      if (captions.length && !done) s.state = "Transcribing · Meet captions";
    }
    if (!stop && !done && s.admitted) {
      failure = "Meet could not process live meeting controls.";
      if (alone(otherParticipants))
        leaveMeeting(s, "Left Meet after being alone");
      for (const row of messages) recordChat(row, capturedAt);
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
    failure = "Meet browser could not set the desktop viewport.";
    await browser("set", "viewport", "1440", "960");
    if (s.stopped) return;
    s.state = "Opening Meet";
    failure = "Meet browser could not open the meeting link.";
    await browser("open", url);
    const deadline = Date.now() + 300000;
    while (!s.stopped) {
      if (await poll(false)) break;
      if (!s.admitted && !s.stopped && admittedStates.includes(s.state)) {
        s.admitted = true;
        if (s.invited) {
          s.notify(notices.joined);
          welcomeDue = Date.now() + 10000;
        }
        failure = "Meet speaker capture could not start.";
        readMonitor = s.speaker?.capture(() => {
          s.errors.playback =
            "Meet speaker capture failed. Reconnect to restore it.";
        });
      }
      if (!s.admitted && Date.now() > deadline) {
        s.errors.meet = "Admission timed out";
        break;
      }
      if (!s.stopped) await Bun.sleep(750);
    }
    if (s.stopped) await poll(true);
  } catch {
    if (!s.stopped) s.errors.meet ??= failure;
  } finally {
    s.state = "Finishing transcript";
    s.stopped = true;
    outbox.length = 0;
    s.freefall?.close();
    await Promise.all([
      s.presentation?.close(),
      browser("close").catch(() => {
        s.browserCloseFailed = true;
        s.errors.meet ??= "Could not confirm Meet browser shutdown";
      }),
      speech.end(),
      chatWrites,
    ]);
    s.state = "Disconnected";
    s.admitted = false;
    s.finished = true;
  }
}
