import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { db, saveDocument } from "./db.js";
import { boardChange } from "./tools.js";

// One native client for this meeting, sharing revisions with the web editor.
export function bindBoard(session) {
  const proc = spawn(
    "container",
    ["exec", "-i", session.name, "python3", "-u", "/opt/folio/board.py"],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  let last,
    chain = Promise.resolve();
  async function sync(change) {
    if (session.stopped || !proc.stdin.writable) return;
    let notice;
    if (change && last) {
      const saved =
        change.revision === last.revision &&
        (await saveDocument(
          session.id,
          "canvas",
          boardChange(last.content, change),
          last.revision,
        ));
      if (!saved) notice = "Canvas changed elsewhere. Please retry your edit.";
    }
    const [doc] =
      await db`select content,revision from documents where meeting=${session.id} and kind='canvas'`;
    if (change || last?.revision !== doc.revision) {
      proc.stdin.write(JSON.stringify({ ...doc, notice }) + "\n");
      last = doc;
    }
  }
  function queue(line) {
    chain = chain
      .then(() => sync(line ? JSON.parse(line) : null))
      .catch((e) => {
        session.errors.board = e.message;
      });
  }
  const timer = setInterval(queue, 600);
  proc.on("exit", () => {
    clearInterval(timer);
    if (!session.stopped)
      session.errors.board = "Canvas disconnected. Reconnect to resume.";
  });
  proc.stdin.on("error", () => clearInterval(timer));
  createInterface({ input: proc.stdout }).on("line", queue);
  queue();
  return () => {
    clearInterval(timer);
    proc.stdin.end();
  };
}
