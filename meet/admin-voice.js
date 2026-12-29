import { readBody, validWav } from "../desktop/speech.js";
import { recognize } from "../stream.js";

const maxBytes = 44 + 20 * 16000 * 2;
const active = new WeakSet();
const fail = (message, status) => new Response(message, { status });

// An explicit private recording is one request. It never enters the Meet
// mixer, caption fallback, chat history or the shared transcript.
export async function adminVoice(session, req, valid) {
  if (req.headers.get("content-type")?.split(";")[0].trim() !== "audio/wav")
    return fail("Expected a WAV recording", 415);
  const issued = Date.now();
  const turn = session?.freefall?.turn();
  const available = () =>
    session?.admitted &&
    !session.stopped &&
    !session.finished &&
    !req.signal.aborted &&
    !turn?.aborted &&
    valid() &&
    session.freefall &&
    !["off", "unconfigured"].includes(session.freefall.status.state);
  if (!available()) return fail("Folio is unavailable in this meeting", 409);
  if (active.has(session))
    return fail("Another recording is being decoded", 409);
  active.add(session);
  try {
    const wav = await readBody(req, maxBytes);
    if (wav instanceof Response) return wav;
    if (!validWav(wav)) return fail("Invalid microphone recording", 400);
    if (!available()) return fail("Meeting or desktop changed", 409);
    const decoded = await session.freefall.transcribe(wav, "admin_voice");
    if (!available()) return fail("Meeting or desktop changed", 409);
    const { segments } = decoded ?? (await recognize(wav, 1, true));
    const text = segments
      .map((s) => s.text.trim())
      .join(" ")
      .trim();
    if (!text) return fail("No clear speech detected. Try again.", 422);
    if (text.length > 1000) return fail("Try a shorter request", 422);
    if (!available()) return fail("Meeting or desktop changed", 409);
    // The bridge owns action progress and errors. Do not hold this HTTP
    // request open while the desktop starts or a queued task runs.
    const id = crypto.randomUUID();
    void session.forward("admin_voice", text, issued, id);
    return Response.json(
      { id, text },
      { status: 202, headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return fail("Could not transcribe the recording. Try again.", 503);
  } finally {
    active.delete(session);
  }
}
