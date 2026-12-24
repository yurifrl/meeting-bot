import { listen, recognize } from "./stream.js";
import { db, append } from "./db.js";
import { actions, edit } from "./tools.js";
const role = process.argv[2];
async function project() {
  await db.begin(async (tx) => {
    const pending =
      await tx`select s.*,m.source from segments s join meetings m on s.meeting=m.id where not exists(select 1 from processed p where p.meeting=s.meeting and p.event=s.event) order by s.ms,s.event limit 50 for update of s`;
    for (const s of pending) {
      const claim =
        await tx`insert into processed values(${s.meeting},${s.event}) on conflict do nothing returning event`;
      if (!claim.length) continue;
      const ops = actions(s.body);
      for (const op of ops) {
        const [doc] =
          await tx`select content from documents where meeting=${s.meeting} and kind=${op.kind} for update`;
        await tx`update documents set content=${JSON.stringify(edit(doc.content, op))}::text::jsonb,revision=revision+1 where meeting=${s.meeting} and kind=${op.kind}`;
      }
    }
  });
}
if (role !== "workspace") listen(role);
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
while (role === "workspace") {
  try {
    await project();
  } catch (e) {
    console.error(role, e.message);
  }
  await Bun.sleep(900);
}
