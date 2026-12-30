import { bufferSpeech, decode } from "./media.js";
import { append, db } from "./db.js";
export async function recognize(bytes, attempts = 1, meet = false) {
  const url = (process.env.SPEECH || "http://127.0.0.1:4783") + "/";
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await Bun.sleep(250 * attempt);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: meet ? { "X-Folio-Source": "meet" } : undefined,
        body: bytes,
        signal: AbortSignal.timeout(Math.floor(90000 / attempts)),
      });
      if (res.ok) return await res.json();
      await res.body?.cancel();
      if (res.status < 500 && ![408, 429].includes(res.status)) break;
    } catch {
      // Retry a failed connection, timeout or interrupted response.
    }
  }
  throw Error("Speech engine could not decode this file");
}
export function transcription(
  id,
  onError = (e) => console.error("Speech batch failed", e.message),
  onSpeech,
  query = db,
  { desktopSpeech, authority } = {},
) {
  let chain = Promise.resolve();
  let pending = 0;
  function enqueue(write) {
    if (pending >= 12) {
      onError(Error("Speech queue full"));
      return;
    }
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
  const interrupted = new Set();
  const pauseMs = 850;
  function emit(turn) {
    if (turn.text && !turn.failed && !turn.dropped && !turn.signal?.aborted)
      onSpeech?.(turn.text, turn.start);
    turn.text = "";
    turn.until = null;
    turn.failed = false;
  }
  function decodeBatch(who, at, bytes) {
    const turn = utterances.get(who);
    const end = at + (bytes.length - 44) / 32;
    const queued = enqueue(async () => {
      try {
        // Retry only decoding, in this batch's place in the write queue.
        const decoded =
          !turn?.signal?.aborted && desktopSpeech
            ? await desktopSpeech(bytes)
            : undefined;
        const { segments, language } =
          decoded ?? (await recognize(bytes, 3, !!onSpeech));
        for (const [i, seg] of segments.entries()) {
          const start = at + Math.round(seg.start * 1000);
          if (turn?.until != null && start - turn.until >= pauseMs) emit(turn);
          const count = await append(
            query,
            id,
            JSON.stringify([who, at, i]),
            who,
            seg.text,
            language,
            start,
          );
          if (!turn) continue;
          turn.until = at + Math.round((seg.end ?? seg.start) * 1000);
          // A duplicate or skipped row can change the meaning of either half.
          if (!count) turn.failed = true;
          if (turn.failed) continue;
          if (!turn.text) turn.start = start;
          turn.text += (turn.text ? " " : "") + seg.text;
          // Discard an overlong continuous transmission instead of forwarding
          // a truncated request. Continue saving every row to the transcript.
          if (turn.text.length > 4096) turn.failed = true;
        }
        if (turn?.until != null && end - turn.until >= pauseMs) emit(turn);
      } catch (error) {
        if (turn) {
          turn.failed = true;
          turn.until = end;
        }
        throw error;
      }
    });
    // Backpressure is detected before earlier batches finish. Keep this
    // source muted for dispatch until capture explicitly flushes the gap.
    if (turn && !queued) turn.dropped = true;
  }
  // Meet flushes on silence. Give a spoken request room to finish before
  // forcing a decode. Continuous lab streams rely on shorter timed batches.
  const buffer = bufferSpeech(decodeBatch, onSpeech ? 12 : 5);
  function flush(who) {
    interrupted.delete(who);
    buffer.flush(who);
    const turn = utterances.get(who);
    if (!turn) return;
    utterances.delete(who);
    // Even an exact full window can be followed by a quiet poll.
    chain = chain.then(() => emit(turn)).catch(onError);
    return chain;
  }
  return {
    gap(who) {
      // Keep both sides for the transcript, but neither half of a clipped
      // request can run. Invalidate queued decodes before flushing the tail.
      const turn = utterances.get(who);
      if (turn) turn.dropped = true;
      flush(who);
      if (onSpeech) interrupted.add(who);
    },
    push(frame) {
      // Retain permission from the first sample, even when a desktop is
      // replaced between capture, decoding, persistence and dispatch.
      if (onSpeech && !utterances.has(frame.who)) {
        const turn = { text: "", signal: frame.signal ?? authority?.() };
        // Whisper may find the first real pause inside the recovered audio.
        if (interrupted.delete(frame.who)) {
          turn.failed = true;
          turn.until = frame.at;
        }
        utterances.set(frame.who, turn);
      }
      buffer.push(frame);
    },
    flush,
    caption({ speaker, text, at, capturedAt = at, signal = authority?.() }) {
      const event = JSON.stringify(["caption", at, speaker]);
      return enqueue(async () => {
        if (
          (await append(query, id, event, speaker, text, null, at)) &&
          !signal?.aborted
        )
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
