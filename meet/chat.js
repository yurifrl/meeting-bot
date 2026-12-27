// Collect fresh messages only. The desktop decides which are addressed to it.
export function readChat() {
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
    if (now - cursor.since < 1500 || i <= last || (cursor.last && last < 0))
      continue;
    fresh.push(body.innerText);
  }
  if (messages.length && cursor.seen.has(messages.at(-1).dataset.messageId))
    cursor.last = messages.at(-1).dataset.messageId;
  return fresh;
}
