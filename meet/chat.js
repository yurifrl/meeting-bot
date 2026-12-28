// Collect fresh messages only. The active AI decides which are addressed to it.
export function readChat(notices = []) {
  const chat = [...document.querySelectorAll('button,[role="button"]')].find(
    (b) =>
      b.getClientRects().length &&
      !b.disabled &&
      !b.closest("[data-message-id]") &&
      /^(chat com todos|chat with everyone|in-call messages)$/i.test(
        b.ariaLabel || b.dataset.tooltip,
      ),
  );
  const cursor = (window.folioChat ??= { seen: new Set(), retry: 0 });
  const now = Date.now();
  if (!chat || chat.getAttribute("aria-expanded") === "false") {
    if (chat && now >= cursor.retry) {
      cursor.retry = now + 5000;
      chat.click();
    }
    cursor.since = null;
    return [];
  }
  const messages = [...document.querySelectorAll("[data-message-id]")];
  if (
    !messages.length &&
    !document.querySelector("textarea[data-panel-focus-target]")
  )
    return [];
  cursor.since ??= now;
  const last = messages.findIndex(
    (node) => node.dataset.messageId === cursor.last,
  );
  const fresh = [];
  for (const [i, node] of messages.entries()) {
    const id = node.dataset.messageId;
    if (!id || cursor.seen.has(id)) continue;
    const body = node.querySelector('[jsname="dTKtvb"],[data-message-text]');
    if (!body?.innerText?.trim()) continue;
    cursor.seen.add(id);
    if (
      now - cursor.since < 1500 ||
      i <= last ||
      (cursor.last && last < 0) ||
      notices.includes(body.innerText.trim())
    )
      continue;
    fresh.push(body.innerText);
  }
  if (messages.length && cursor.seen.has(messages.at(-1).dataset.messageId))
    cursor.last = messages.at(-1).dataset.messageId;
  return fresh;
}

// Runs synchronously in the admitted tab, after reading chat. If Meet enables
// Send asynchronously, resume on the next live poll, never on a detached timer.
export function sendNotice(text, lastAttempt) {
  const cursor = window.folioChat;
  if (cursor?.since == null) return false;
  const visible = (node) =>
    node.getClientRects().length && !node.closest("[data-message-id]");
  const fields = [
    ...document.querySelectorAll("textarea[data-panel-focus-target]"),
  ].filter(visible);
  if (fields.length !== 1) return false;
  const [field] = fields;
  if (field.disabled || field.readOnly) return false;
  const ownDraft =
    cursor.draft?.field === field &&
    cursor.draft.text === text &&
    field.value === text;
  if (!ownDraft) delete cursor.draft;
  if (field.value && !ownDraft) return false;
  // Never click a generic Send control elsewhere in the call.
  const panel =
    field.closest(
      'form,section,[data-panel-id],[role="complementary"],[role="region"],[role="dialog"]',
    ) || field.parentElement;
  if (!panel) return false;
  const buttons = [...panel.querySelectorAll('button,[role="button"]')].filter(
    (node) =>
      visible(node) &&
      [node.ariaLabel, node.dataset.tooltip, node.innerText].some(
        (label) =>
          label &&
          /^(send( (a )?message( to everyone)?)?|enviar( (uma )?mensagem( para todos)?)?)$/i.test(
            label.trim(),
          ),
      ),
  );
  if (buttons.length !== 1) return false;
  const [send] = buttons;
  function fill(value) {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (!ownDraft) {
    cursor.draft = { field, text };
    fill(text);
  }
  if (field.value !== text) return false;
  if (send.disabled || send.getAttribute("aria-disabled") === "true") {
    if (lastAttempt) {
      delete cursor.draft;
      fill("");
    }
    return false;
  }
  delete cursor.draft;
  send.click();
  return true;
}
