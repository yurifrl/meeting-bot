import { bufferSpeech, decode } from "./media.js";
import { append, db } from "./db.js";
export async function recognize(bytes) {
  const res = await fetch(
    (process.env.SPEECH || "http://127.0.0.1:4783") + "/",
    { method: "POST", body: bytes, signal: AbortSignal.timeout(90000) },
  );
  if (!res.ok) throw Error("Speech engine could not decode this file");
  return res.json();
}
export function transcription(
  id,
  onError = (e) => console.error("Speech batch failed", e.message),
  onSpeech,
  query = db,
) {
  let chain = Promise.resolve();
  let pending = 0;
  function enqueue(write) {
    if (pending >= 12) return onError(Error("Speech queue full"));
    pending++;
    chain = chain
      .then(write)
      .catch(onError)
      .finally(() => pending--);
    return chain;
  }
  // Keep transcript rows at Whisper's timestamps. Its decoding windows and
  // segment boundaries can land in the middle of a single spoken request.
  const utterances = new Map();
  const pauseMs = 850;
  function emit(turn) {
    if (turn.text && !turn.failed) onSpeech?.(turn.text, turn.start);
    turn.text = "";
    turn.until = null;
  }
  const buffer = bufferSpeech((who, at, bytes) => {
    if (onSpeech && !utterances.has(who)) utterances.set(who, { text: "" });
    const turn = utterances.get(who);
    const queued = enqueue(async () => {
      try {
        const { segments, language } = await recognize(bytes);
        for (const [i, seg] of segments.entries()) {
          const start = at + Math.round(seg.start * 1000);
          const count = await append(
            query,
            id,
            JSON.stringify([who, at, i]),
            who,
            seg.text,
            language,
            start,
          );
          if (!turn || !count || turn.failed) continue;
          if (turn.until != null && start - turn.until >= pauseMs) emit(turn);
          if (!turn.text) turn.start = start;
          turn.text += (turn.text ? " " : "") + seg.text;
          turn.until = at + Math.round((seg.end ?? seg.start) * 1000);
          // Discard an overlong continuous transmission instead of forwarding
          // a truncated request. Continue saving every row to the transcript.
          if (turn.text.length > 4096) turn.failed = true;
        }
        if (
          turn?.until != null &&
          at + (bytes.length - 44) / 32 - turn.until >= pauseMs
        )
          emit(turn);
      } catch (error) {
        if (turn) turn.failed = true;
        throw error;
      }
    });
    if (turn && !queued) turn.failed = true;
  });
  function flush(who) {
    buffer.flush(who);
    const turn = utterances.get(who);
    if (!turn) return;
    utterances.delete(who);
    // Even an exact five-second window can be followed by a quiet poll.
    chain = chain.then(() => emit(turn)).catch(onError);
    return chain;
  }
  return {
    push: buffer.push,
    flush,
    caption({ speaker, text, at, capturedAt = at }) {
      const event = JSON.stringify(["caption", at, speaker]);
      return enqueue(async () => {
        if (await append(query, id, event, speaker, text, null, at))
          onSpeech?.(text, capturedAt);
      });
    },
    end() {
      buffer.end();
      for (const who of utterances.keys()) flush(who);
      return chain;
    },
  };
}
export function listen(role) {
  const desktop = role === "desktop";
  Bun.serve({
    port: desktop ? 4785 : 4784,
    hostname: process.env.BIND || "127.0.0.1",
    async fetch(req, server) {
      const origin = req.headers.get("origin");
      if (
        origin &&
        !["http://127.0.0.1:4781", "http://localhost:4781"].includes(origin)
      )
        return new Response(null, { status: 403 });
      const id = new URL(req.url).pathname.slice(1);
      if (
        !/^[a-f0-9-]{36}$/.test(id) ||
        !(await db`select id from meetings where id=${id} and not closed`)
          .length
      )
        return new Response(null, { status: 404 });
      if (!server.upgrade(req, { data: { id } }))
        return new Response(null, { status: 426 });
    },
    websocket: {
      maxPayloadLength: 500000,
      open(ws) {
        const s = ws.data;
        if (desktop) {
          s.bytes = 0;
          // An isolated desktop container can bind this to its virtual microphone.
          if (process.env.PULSE_SINK_NAME)
            s.sink = Bun.spawn(
              [
                "pacat",
                "--playback",
                "--raw",
                "--format=s16le",
                "--channels=1",
                "--rate=16000",
                "--device",
                process.env.PULSE_SINK_NAME,
              ],
              { stdin: "pipe" },
            );
          return;
        }
        s.buffer = transcription(s.id);
      },
      message(ws, msg) {
        try {
          const f = decode(role, JSON.parse(msg));
          if (desktop) {
            const s = ws.data;
            if (s.sink) s.sink.stdin.write(f.pcm);
            s.bytes += f.pcm.length;
            ws.send(
              JSON.stringify({
                received: s.bytes,
                output: s.sink ? "pulse" : "test",
              }),
            );
          } else ws.data.buffer.push(f);
        } catch {
          ws.close(1003, "Invalid audio frame");
        }
      },
      close(ws) {
        ws.data.buffer?.end();
        ws.data.sink?.stdin.end();
      },
    },
  });
}
