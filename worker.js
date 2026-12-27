import { listen, recognize } from "./stream.js";
import { db, append } from "./db.js";
const role = process.argv[2];
if (role !== "desktop" && role !== "transcriber")
  throw Error("Unknown worker role");
listen(role);
if (role === "transcriber")
  Bun.serve({
    hostname: process.env.BIND || "127.0.0.1",
    port: 4782,
    idleTimeout: 120,
    maxRequestBodySize: 16000000,
    async fetch(req) {
      const id = new URL(req.url).pathname.slice(1);
      if (req.method !== "POST" || !/^[a-f0-9-]{36}$/.test(id))
        return new Response(null, { status: 400 });
      let audio;
      try {
        audio = await recognize(await req.arrayBuffer());
      } catch (e) {
        return new Response(e.message, { status: 422 });
      }
      const { segments, language } = audio;
      if (!segments.length)
        return new Response("No speech detected", { status: 422 });
      const batch = crypto.randomUUID();
      await db.begin(async (tx) => {
        const [m] =
          await tx`select id from meetings where id=${id} and not closed for update`;
        if (!m) throw Error("Meeting closed");
        const [{ start }] =
          await tx`select coalesce(max(ms)+1000,0) as start from segments where meeting=${id}`;
        for (const [i, s] of segments.entries())
          await append(
            tx,
            id,
            batch + i,
            "Audio",
            s.text,
            language,
            Number(start) + Math.round(s.start * 1000),
          );
      });
      return Response.json({ count: segments.length });
    },
  });
