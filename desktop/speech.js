export const jsonLimit = 16 * 1024;
export const audioLimit = 1024 * 1024;

// Bun's server limit covers all routes. Enforce each route's own byte limit
// before parsing, including requests sent without a Content-Length.
export async function readBody(req, limit) {
  if (Number(req.headers.get("content-length")) > limit)
    return new Response(null, { status: 413 });
  if (!req.body) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req.body) {
      size += chunk.byteLength;
      if (size > limit) return new Response(null, { status: 413 });
      chunks.push(chunk);
    }
  } catch {
    return new Response(null, { status: 400 });
  }
  return Buffer.concat(chunks, size);
}

// Accept only the canonical mono, 16 kHz PCM16 header emitted by media.wav.
// The desktop image has no reason to decode arbitrary media containers.
export function validWav(bytes) {
  return (
    bytes.length > 44 &&
    bytes.length % 2 === 0 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.readUInt32LE(4) === bytes.length - 8 &&
    bytes.toString("latin1", 8, 16) === "WAVEfmt " &&
    bytes.readUInt32LE(16) === 16 &&
    bytes.readUInt16LE(20) === 1 &&
    bytes.readUInt16LE(22) === 1 &&
    bytes.readUInt32LE(24) === 16000 &&
    bytes.readUInt32LE(28) === 32000 &&
    bytes.readUInt16LE(32) === 2 &&
    bytes.readUInt16LE(34) === 16 &&
    bytes.toString("latin1", 36, 40) === "data" &&
    bytes.readUInt32LE(40) === bytes.length - 44
  );
}

export async function speech(
  req,
  activeRevision,
  authority,
  { send = fetch, meet } = {},
) {
  if (req.headers.get("content-type")?.toLowerCase() !== "audio/wav")
    return new Response(null, { status: 415 });
  const header = req.headers.get("x-folio-revision");
  const revision = Number(header);
  if (
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    String(revision) !== header
  )
    return new Response(null, { status: 400 });
  const stale = () =>
    req.signal.aborted || authority.aborted || revision !== activeRevision();
  if (stale()) return new Response(null, { status: 409 });
  const body = await readBody(req, audioLimit);
  if (body instanceof Response) return body;
  if (!validWav(body)) return new Response(null, { status: 400 });
  if (stale()) return new Response(null, { status: 409 });
  // Only explicit Meet batches may reach the visible desktop. Untagged
  // recordings from older Listeners and private admin speech stay private.
  if (req.headers.get("x-folio-source") === "meet") meet?.(body.subarray(44));

  // Leave room for the Listener to handle an unavailable decoder within
  // its 15-second request budget.
  const timeout = AbortSignal.timeout(12000);
  const signal = AbortSignal.any([req.signal, authority, timeout]);
  try {
    const res = await send("http://127.0.0.1:4783/", {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      redirect: "error",
      body,
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel();
      return new Response(null, { status: 502 });
    }
    const { language, segments } = await res.json();
    signal.throwIfAborted();
    if (stale()) return new Response(null, { status: 409 });
    if (typeof language !== "string" || !language || !Array.isArray(segments))
      return new Response(null, { status: 502 });
    const transcript = segments.map(({ start, end, text }) => {
      if (
        !Number.isFinite(start) ||
        start < 0 ||
        !Number.isFinite(end) ||
        end < start ||
        typeof text !== "string" ||
        text.includes("\0")
      )
        throw Error("Invalid speech segment");
      return { start, end, text };
    });
    return Response.json(
      { language, segments: transcript },
      {
        headers: { "Cache-Control": "no-store" },
      },
    );
  } catch {
    if (stale()) return new Response(null, { status: 409 });
    return new Response(null, { status: timeout.aborted ? 504 : 502 });
  }
}
