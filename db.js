import { SQL } from "bun";
export const db = process.env.STUDIO_DB
  // The server and transcriber share a ten-connection role on Nostos.
  ? new SQL(process.env.STUDIO_DB, { max: 4, idleTimeout: 30 })
  : new SQL({
      adapter: "postgres",
      path: process.cwd() + "/.local/.s.PGSQL.54982",
      username: "studio",
      database: "postgres",
      hostname: "127.0.0.1",
      port: 54982,
    });
export const clock =
  "elapsed + coalesce(floor(extract(epoch from (now()-playing))*1000)::integer,0)";
export async function create(title, code) {
  return db.begin((tx) => createIn(tx, title, code));
}
export async function createIn(tx, title, code) {
  const [{ id }] =
    await tx`insert into meetings(title,source,elapsed) values(${title},'local',0) returning id`;
  if (code)
    await tx`insert into meet_links(meeting,code) values(${id},${code})`;
  await tx`insert into documents(meeting,kind,content) values(${id},'notes','""'),(${id},'canvas','[]')`;
  return id;
}
export async function append(q, id, event, speaker, body, lang, ms) {
  const result =
    await q`insert into segments select id,${event},${speaker},${body},${lang},${ms} from meetings where id=${id} and not closed on conflict do nothing`;
  return result.count;
}

export async function appendChat(
  q,
  id,
  { event, speaker, body, ms, bot },
  expectedCode = null,
) {
  // A delayed write from a departed Listener must not enter the new room.
  const result =
    await q`insert into meet_chat(meeting,code,event,speaker,body,ms,bot)
    select m.id,l.code,${event},${speaker},${body},${ms},${bot}
    from meetings m join meet_links l on l.meeting=m.id
    where m.id=${id} and not m.closed and l.code=coalesce(${expectedCode},l.code)
    on conflict do nothing returning 1`;
  return result.length;
}

export async function saveDocument(id, kind, content, revision) {
  const [result] =
    await db`update documents set content=${JSON.stringify(content)}::text::jsonb,revision=revision+1 where meeting=${id} and kind=${kind} and revision=${revision} and exists(select 1 from meetings where id=${id} and not closed) returning revision`;
  return result;
}
