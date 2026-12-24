import { db, saveDocument } from "./db.js";
import { actions, edit } from "./tools.js";

// Chat and transcript automation use the same document operations.
// Never insert chat text into the speech transcript.
export async function answer(id, raw) {
  const text = raw.trim();
  if (text === "/help")
    return "/notes · /note text · /block name · /last · /step";
  if (text === "/last") {
    const [last] =
      await db`select speaker,body from segments where meeting=${id} order by ms desc limit 1`;
    return last
      ? last.speaker + " — " + last.body
      : "No speech transcribed yet.";
  }
  const [action] = actions(text);
  if (!action && text !== "/notes")
    return "Use /help to see the available commands.";
  const kind = action?.kind || "notes";
  const [doc] =
    await db`select content,revision from documents where meeting=${id} and kind=${kind}`;
  if (!action) return doc.content || "No notes yet.";
  const content = edit(doc.content, action);
  if (content.length > (kind === "notes" ? 50000 : 250))
    return "Document limit reached.";
  const saved = await saveDocument(id, kind, content, doc.revision);
  if (!saved) return "The document changed. Please retry.";
  return kind === "canvas" ? "Added to canvas." : "Saved to notes.";
}
