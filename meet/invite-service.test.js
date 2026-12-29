import { SQL } from "bun";
import { expect, test } from "bun:test";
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
