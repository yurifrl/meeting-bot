import { createHash, randomBytes } from "node:crypto";
import { isInvitation } from "./invitation.js";
import { appendChat, createIn } from "../db.js";

const digest = (token) => createHash("sha256").update(token).digest("hex");
const result = (state, status = 200) =>
  Response.json(
    { state },
    { status, headers: { "Cache-Control": "no-store" } },
  );

export function validInvite(data, now) {
  return (
    !!data &&
    typeof data.code === "string" &&
    /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(data.code) &&
    typeof data.event === "string" &&
    !!data.event.trim() &&
    data.event.length <= 512 &&
    !data.event.includes("\0") &&
    typeof data.body === "string" &&
    data.body.length <= 64 &&
    isInvitation(data.body) &&
    Number.isSafeInteger(data.sent) &&
    Math.abs(now - data.sent) < 60000
  );
}

// The regular admin guard and CSRF check protect issuance and revocation.
// The device can only submit invitations, even after the admin signs out.
export async function pairBrowser(db, op) {
  if (op === "revoke") {
    await db`delete from invite_devices`;
    return result("revoked");
  }
  if (op !== "pair") return result("invalid", 400);
  const token = randomBytes(32).toString("base64url");
  await db`delete from invite_devices where expires <= now()`;
  await db`insert into invite_devices(digest,expires) values(${digest(token)},now()+interval '30 days')`;
  return Response.json({ token }, { headers: { "Cache-Control": "no-store" } });
}

// One server owns all Listeners. A move reserves its workspace UUID and
// both room codes in one step, so even simultaneous A→B and B→A cannot race.
export function meetingLock() {
  const rooms = new Map();
  return (keys, action) => {
    const ids = new Set([keys].flat().filter(Boolean));
    const prior = Array.from(ids, (id) => rooms.get(id)).filter(Boolean);
    const pending = Promise.allSettled(prior).then(() => action());
    for (const id of ids) rooms.set(id, pending);
    const release = () => {
      for (const id of ids)
        if (rooms.get(id) === pending) rooms.delete(id);
    };
    pending.then(release, release);
    return pending;
  };
}

export async function activeRoom(query, code, status) {
  const rooms =
    await query`select m.id from meetings m join meet_links l on l.meeting=m.id where l.code=${code} and not m.closed order by m.created desc`;
  return rooms.find((row) => status(row.id).active);
}

export function inviteService({
  db,
  origin,
  enabled,
  status,
  connect,
  lock,
  now = Date.now,
}) {
  const recent = [];
  return async function invite(req) {
    const auth = req.headers.get("authorization");
    if (
      req.method !== "POST" ||
      new URL(req.url).host !== new URL(origin).host ||
      !/^chrome-extension:\/\/[a-p]{32}$/.test(
        req.headers.get("origin") || "",
      ) ||
      !/^Bearer [A-Za-z0-9_-]{43}$/.test(auth || "")
    )
      return result("forbidden", 403);
    const length = Number(req.headers.get("content-length"));
    if (
      !Number.isSafeInteger(length) ||
      length < 1 ||
      length > 4096 ||
      req.headers.get("content-type") !== "application/json"
    )
      return result("invalid", 400);
    const data = await req.json().catch(() => null);
    if (!validInvite(data, now())) return result("invalid", 400);
    const { code, event, body } = data;
    return lock(code, async () => {
      const [device] =
        await db`select 1 from invite_devices where digest=${digest(auth.slice(7))} and expires>now()`;
      if (!device) return result("pair", 401);
      if (!enabled()) return result("disabled", 409);
      if (!validInvite(data, now())) return result("invalid", 400);
      while (recent.length && recent[0] <= now() - 60000) recent.shift();
      if (recent.length >= 8) return result("busy", 429);
      // Reserve before yielding to Postgres. Different rooms run concurrently.
      recent.push(now());
      const accepted = await db.begin(async (tx) => {
        // Claim the original Meet event atomically. Old chat must never
        // reconnect a Listener after it left or after a server restart.
        const inserted =
          await tx`insert into meet_invites(code,event) values(${code},${event}) on conflict do nothing returning event`;
        if (!inserted.length) return;
        const live = await activeRoom(tx, code, status);
        const id =
          live?.id ||
          (await createIn(
            tx,
            "Google Meet · " +
              new Date(now()).toISOString().slice(0, 16).replace("T", " ") +
              " UTC",
            code,
          ));
        await tx`update meet_invites set meeting=${id} where code=${code} and event=${event}`;
        // The invitation happened before admission. Keep it even if Google
        // denies entry or the Listener is interrupted while signing in.
        if (!live)
          await appendChat(tx, id, {
            event,
            body,
            speaker: "Inviting participant",
            ms: 0,
            bot: false,
          });
        return { id, existing: !!live };
      });
      if (!accepted) return result("duplicate");
      if (accepted.existing)
        return result(status(accepted.id).admitted ? "active" : "pending");
      await connect({
        id: accepted.id,
        created: now(),
        code,
        source: "local",
        invited: true,
      });
      return result("requested", 202);
    });
  };
}
