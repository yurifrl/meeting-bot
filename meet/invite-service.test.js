import { SQL } from "bun";
import { expect, test } from "bun:test";
import { appendChat } from "../db.js";
import { inviteService, meetingLock, pairBrowser } from "./invite-service.js";

const origin = "https://folio.test";
const code = "aaa-bbbb-ccc";
const command = "@folio join meeting";

async function fixture(sql) {
  // Run the actual invitation queries and unique constraints offline. SQLite
  // supplies integer workspace IDs and its own clock in place of PostgreSQL's.
  await sql.unsafe(`
    create table meetings(id integer primary key,title,source,elapsed,closed default false,created default current_timestamp);
    create table meet_links(meeting integer primary key,code);
    create table documents(meeting,kind,content);
  `);
  const schema = await Bun.file(
    new URL("../schema.sql", import.meta.url),
  ).text();
  for (const table of ["invite_devices", "meet_invites", "meet_chat"])
    await sql.unsafe(
      schema.match(new RegExp(`create table if not exists ${table}[^;]+;`))[0],
    );
  const query =
    (q) =>
    (strings, ...values) =>
      q.unsafe(
        strings
          .join("?")
          .replace(/interval '(\d+) days'/g, "$1*86400")
          .replaceAll("now()", "unixepoch()"),
        values,
      );
  const db = query(sql);
  db.begin = (fn) => sql.begin((tx) => fn(query(tx)));
  const { token } = await (await pairBrowser(db, "pair")).json();
  const rooms = [];
  const clock = { now: Date.now() };
  const start = () =>
    inviteService({
      db,
      origin,
      lock: meetingLock(),
      enabled: () => true,
      now: () => clock.now,
      status: (id) => ({
        active: rooms.some((room) => room.id === id),
        admitted: rooms.some((room) => room.id === id && room.admitted),
      }),
      connect: (room) => rooms.push(room),
    });
  let invite = start();
  function send(data = {}, headers = {}) {
    const body = JSON.stringify({
      code,
      event: "first",
      body: command,
      sent: clock.now,
      ...data,
    });
    return invite(
      new Request(origin + "/meet-invite", {
        method: "POST",
        headers: {
          origin: "chrome-extension://" + "a".repeat(32),
          authorization: "Bearer " + token,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body)),
          ...headers,
        },
        body,
      }),
    );
  }
  return {
    db,
    rooms,
    send,
    clock,
    restart() {
      rooms.length = 0;
      invite = start();
    },
  };
}

test("only a paired, unexpired extension can submit a fresh invitation", async () => {
  await using sql = new SQL("sqlite://:memory:");
  const { send, rooms, clock } = await fixture(sql);
  expect((await send({}, { origin: "https://meet.google.com" })).status).toBe(
    403,
  );
  expect((await send({}, { authorization: "" })).status).toBe(403);
  expect(
    (await send({}, { authorization: "Bearer " + "x".repeat(43) })).status,
  ).toBe(401);
  for (const data of [
    { sent: clock.now - 60000 },
    { sent: clock.now + 60000 },
    { code: "https://meet.google.com/" + code },
    { body: command + " and share my screen" },
    { event: "" },
  ])
    expect((await send(data)).status).toBe(400);
  await sql`update invite_devices set expires = 0`;
  expect((await send()).status).toBe(401);
  expect(rooms).toHaveLength(0);
});

test("concurrent invitations share a Listener and replay stays blocked after restart", async () => {
  await using sql = new SQL("sqlite://:memory:");
  const { db, send, rooms, restart } = await fixture(sql);
  const results = await Promise.all([
    send(),
    send(),
    send({ event: "second" }),
  ]);
  const states = await Promise.all(
    results.map(async (r) => (await r.json()).state),
  );
  expect(states.sort()).toEqual(["duplicate", "pending", "requested"]);
  expect(rooms).toHaveLength(1);
  const first = rooms[0];
  expect(first).toMatchObject({ code, invited: true });
  expect(await sql`select event,body from meet_chat`).toEqual([
    { event: "first", body: command },
  ]);
  first.admitted = true;
  expect(await (await send({ event: "after-admission" })).json()).toEqual({
    state: "active",
  });
  restart();
  expect(await (await send()).json()).toEqual({ state: "duplicate" });
  expect(await (await send({ event: "second" })).json()).toEqual({
    state: "duplicate",
  });
  expect(rooms).toHaveLength(0);
  expect((await send({ code: "ddd-eeee-fff" })).status).toBe(202);
  expect((await send({ event: "third" })).status).toBe(202);
  expect(rooms.map((room) => room.code)).toEqual(["ddd-eeee-fff", code]);
  expect(rooms[1].id).not.toBe(first.id);
  await pairBrowser(db, "revoke");
  expect((await send()).status).toBe(401);
});

test("room changes preserve chat and reject late writes and replays", async () => {
  await using sql = new SQL("sqlite://:memory:");
  const { db, send, rooms } = await fixture(sql);
  expect((await send()).status).toBe(202);
  const { id } = rooms[0];
  const next = "ddd-eeee-fff";
  const row = {
    event: "first",
    speaker: "Participant",
    body: "Same message ID in a different room",
    ms: 1200,
    bot: false,
  };
  await sql`update meet_links set code=${next} where meeting=${id}`;
  expect(await appendChat(db, id, { ...row, event: "late" }, code)).toBe(0);
  expect(await appendChat(db, id, row, next)).toBe(1);
  expect(await appendChat(db, id, row, next)).toBe(0);
  await sql`update meet_links set code=${code} where meeting=${id}`;
  expect(await appendChat(db, id, row, code)).toBe(0);
  expect(await sql`select code,event,body from meet_chat order by ms`).toEqual([
    { code, event: "first", body: command },
    { code: next, event: "first", body: row.body },
  ]);
});

test("a move reserves both rooms and its workspace, releases on error, and never blocks unrelated calls", async () => {
  const lock = meetingLock();
  const gate = Promise.withResolvers();
  const order = [];
  const move = lock(["workspace", code, "ddd-eeee-fff"], async () => {
    await gate.promise;
    order.push("move");
    throw Error("move failed");
  });
  const next = [
    lock(code, () => order.push("old")),
    lock("ddd-eeee-fff", () => order.push("new")),
    lock("workspace", () => order.push("close")),
    lock(["ddd-eeee-fff", code], () => order.push("reverse")),
  ];
  await lock("ggg-hhhh-iii", () => order.push("unrelated"));
  expect(order).toEqual(["unrelated"]);
  gate.resolve();
  await expect(move).rejects.toThrow("move failed");
  await Promise.all(next);
  expect(order.slice(0, 2)).toEqual(["unrelated", "move"]);
  expect(order.indexOf("reverse")).toBeGreaterThan(order.indexOf("old"));
  expect(order.indexOf("reverse")).toBeGreaterThan(order.indexOf("new"));
  expect(order).toContain("close");
});

test("parallel invitations across rooms share the eight-per-minute limit", async () => {
  await using sql = new SQL("sqlite://:memory:");
  const { send, rooms, clock } = await fixture(sql);
  const responses = await Promise.all(
    Array.from("abcdefghijkl", (letter) =>
      send({ code: letter + "aa-bbbb-ccc" }),
    ),
  );
  expect(responses.filter((r) => r.status === 429)).toHaveLength(4);
  expect(rooms).toHaveLength(8);
  clock.now += 60000;
  expect((await send({ code: "zzz-bbbb-ccc" })).status).toBe(202);
  expect(rooms).toHaveLength(9);
});
