import { SQL } from "bun";
import { runInNewContext } from "node:vm";
import { expect, test } from "bun:test";
import { appendChat } from "../db.js";
import { readChatRow, readChat, sendNotice } from "./chat.js";

for (const [more, chat, send] of [
  ["More options", "In-call messages", "Send a message"],
  ["Mais opções", "Mensagens na chamada", "Enviar uma mensagem"],
]) {
  test(
    "compact Meet opens " + chat + " and sends without a permanent Chat button",
    () => {
      let now = 0,
        stage = 0;
      const messages = [];
      const control = {
        dataset: {},
        getAttribute: () => null,
        getClientRects: () => [1],
        closest: () => null,
        click: () => stage++,
      };
      const field = {
        ...control,
        value: "",
        dispatchEvent() {},
        parentElement: {
          querySelectorAll: () => [],
          parentElement: {
            querySelectorAll: () => [{ ...control, ariaLabel: send }],
          },
        },
      };
      const context = {
        Date: { now: () => now },
        Event,
        window: {},
        document: {
          querySelector: () => (stage >= 2 ? field : null),
          querySelectorAll(selector) {
            if (selector === "[data-message-id]") return messages;
            if (selector.startsWith("textarea")) return [field];
            if (!stage) return [{ ...control, ariaLabel: more }];
            if (stage === 1 && selector.includes("menuitem"))
              return [{ ...control, innerText: "chat\n" + chat }];
            return [];
          },
        },
      };
      const read = () =>
        runInNewContext(`(${readChat})(${readChatRow})`, context);
      const announce = () =>
        runInNewContext(`(${sendNotice})("Folio · Ready", false)`, context);
      for (now of [0, 750, 1500]) expect(read()).toEqual([]);
      expect(stage).toBe(2);
      expect(announce()).toBe(false);
      now = 2250;
      // A delayed history row initially has an ID but no message body.
      let oldText = "";
      messages.push({
        dataset: { messageId: "old", senderName: "Ana" },
        querySelector: () => ({ innerText: oldText }),
      });
      expect(read()).toEqual([]);
      expect(announce()).toBe(false);
      now = 3000;
      oldText = "@Folio leave";
      expect(read()).toEqual([]);
      expect(announce()).toBe(true);
      expect(stage).toBe(3);
      // The reply and notice can reach the Listener in the same poll.
      now = 3750;
      messages.push(
        {
          dataset: { messageId: "notice" },
          querySelector: (q) =>
            q.includes("dTKtvb") ? { innerText: field.value } : null,
        },
        { dataset: { messageId: "notice" }, matches: () => true },
        {
          dataset: { messageId: "reply", senderName: "Ana" },
          querySelector: () => ({ innerText: "@Folio share" }),
        },
      );
      expect(read()).toEqual([
        { event: "notice", body: "Folio · Ready", speaker: "Folio", bot: true },
        { event: "reply", body: "@Folio share", speaker: "Ana", bot: false },
      ]);
      expect(read()).toEqual([]);
    },
  );
}

test("read sender metadata, never participant text or a surrounding button", () => {
  const row = {
    dataset: { messageId: "1" },
    closest: () => ({ dataset: { senderName: "Ana" } }),
    querySelector: (q) =>
      q.includes("dTKtvb")
        ? { innerText: "You\n@Folio a message <b>as written</b> " }
        : null,
  };
  expect(readChatRow(row)).toEqual({
    event: "1",
    speaker: "Ana",
    body: "You\n@Folio a message <b>as written</b> ",
    bot: false,
  });
  row.closest = () => null;
  expect(readChatRow(row).speaker).toBe("Participant");
  expect(readChatRow(row, "You", null).speaker).toBeNull();
  row.dataset.senderName = "You";
  expect(readChatRow(row)).toMatchObject({ speaker: "You", bot: false });
  delete row.dataset.senderName;
  row.dataset.isSelf = "true";
  expect(readChatRow(row)).toMatchObject({ speaker: "Folio", bot: true });
  expect(readChatRow(row, "You").speaker).toBe("You");
  row.dataset.isSelf = "false";
  row.querySelector = (q) => ({
    innerText: q.includes(".poVWob") ? "Jo" : "Ana",
  });
  expect(readChatRow(row)).toMatchObject({
    speaker: "Jo",
    body: "Ana",
    bot: false,
  });
  row.dataset.senderName = "Você";
  expect(readChatRow(row)).toMatchObject({ speaker: "Você", bot: false });
});

test("malformed and oversized Meet messages never become partial requests", () => {
  for (const [messageId, innerText] of [
    ["", "text"],
    ["bad\0id", "text"],
    ["x".repeat(513), "text"],
    ["1", " "],
    ["1", "a\0b"],
    ["1", "x".repeat(8001)],
  ]) {
    expect(
      readChatRow({
        dataset: { messageId },
        querySelector: () => ({ innerText }),
      }),
    ).toBeUndefined();
  }
});

test("Meet chat writes deduplicate by meeting and event, preserve text and reject late arrivals", async () => {
  // Exercise the production table and insert in memory, independently of
  // the local PostgreSQL instance and any existing meeting data.
  const q = new SQL("sqlite://:memory:");
  try {
    await q`create table meetings(id uuid primary key, closed boolean)`;
    await q`create table meet_links(meeting uuid primary key, code text not null)`;
    const schema = await Bun.file(
      new URL("../schema.sql", import.meta.url),
    ).text();
    await q.unsafe(
      schema.match(/create table if not exists meet_chat[\s\S]*?;/)[0],
    );
    await q`insert into meetings values('first',false),('second',false)`;
    await q`insert into meet_links values('first','aaa-bbbb-ccc'),('second','aaa-bbbb-ccc')`;
    const row = {
      event: "1",
      speaker: "Jo",
      body: "What's next?",
      ms: 42,
      bot: false,
    };
    expect(await appendChat(q, "first", row)).toBe(1);
    expect(await appendChat(q, "first", { ...row, body: "Changed" })).toBe(0);
    expect(await appendChat(q, "second", row)).toBe(1);
    await q`update meetings set closed=true where id='first'`;
    expect(await appendChat(q, "first", { ...row, event: "2" })).toBe(0);
    const saved = await q`select * from meet_chat where meeting='first'`;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toEqual({
      meeting: "first",
      code: "aaa-bbbb-ccc",
      ...row,
      bot: 0,
    });
  } finally {
    await q.close();
  }
});
