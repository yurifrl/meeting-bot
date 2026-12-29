// Shared by the Listener and the participant extension. This runs inside Meet,
// where "You" refers to the owner of that tab. Read names from the row or its
// sender group, never by splitting participant-controlled message text.
export function readChatRow(
  node,
  selfName = "Folio",
  unknownName = "Participant",
) {
  const event = node.dataset.messageId;
  const body = node.querySelector(
    '[jsname="dTKtvb"],[data-message-text]',
  )?.innerText;
  if (
    !event?.trim() ||
    event.length > 512 ||
    event.includes("\0") ||
    !body?.trim() ||
    body.length > 8000 ||
    body.includes("\0")
  )
    return;
  const labels = "[data-message-sender],[data-sender-name],[data-sender]";
  const group = node.closest?.(labels);
  const author = node.querySelector(labels + ",.poVWob");
  const sender = (data) =>
    data?.senderName || data?.messageSender || data?.sender;
  const name = (
    sender(node.dataset) ||
    sender(author?.dataset) ||
    author?.innerText ||
    sender(group?.dataset) ||
    ""
  ).trim();
  const self =
    node.dataset.isSelf ?? node.closest?.("[data-is-self]")?.dataset?.isSelf;
  const bot = self === "true";
  const speaker = bot
    ? selfName
    : !name
      ? unknownName
      : name.length <= 200 && !name.includes("\0")
        ? name
        : "Participant";
  return { event, speaker, body, bot };
}

// Ignore the initial history and late backfills. The sender waits for this
// same boundary before announcing that Folio is ready to receive replies.
export function readChat(readRow = readChatRow, welcome) {
  const cursor = (window.folioChat ??= {
    seen: new Set(),
    sent: new Set(),
    welcome,
    retry: 0,
  });
  const now = Date.now();
  // Meet repeats the message ID on a nested pin button.
  const messages = [...document.querySelectorAll("[data-message-id]")].filter(
    (node) => !node.matches?.('button,[role="button"]'),
  );
  const field = document.querySelector("textarea[data-panel-focus-target]");
  const visible = (node) => node?.getClientRects?.().length;
  // In compact Meet the menu item disappears as soon as the panel opens.
  if (
    !(visible(field) && !field.closest("[data-message-id]")) &&
    !messages.some(visible)
  ) {
    const controls = [
      ...document.querySelectorAll('button,[role="button"],[role="menuitem"]'),
    ].filter(
      (b) =>
        visible(b) &&
        !b.disabled &&
        b.getAttribute("aria-disabled") !== "true" &&
        !b.closest("[data-message-id],[data-participant-id]"),
    );
    const matching = (pattern) =>
      controls.filter((b) =>
        [
          b.ariaLabel,
          b.dataset?.tooltip,
          ...(b.innerText || "").split("\n"),
        ].some((text) => text && pattern.test(text.trim())),
      );
    const chat = matching(
      /^(chat com todos|chat with everyone|in-call messages|mensagens na chamada|mensagens durante a chamada)$/i,
    );
    if (chat.length !== 1 || chat[0].getAttribute("aria-expanded") !== "true") {
      const actions = chat.length
        ? chat
        : matching(/^(more options|mais opções)$/i);
      if (
        actions.length === 1 &&
        (now >= cursor.retry || (chat.length && cursor.menu))
      ) {
        cursor.menu = !chat.length;
        cursor.retry = now + 5000;
        actions[0].click();
      }
      cursor.readyAt = null;
      return [];
    }
  }
  if (!messages.length && !field) return [];
  cursor.readyAt ??= now + 1500;
  const settling = now < cursor.readyAt;
  const last = messages.findIndex(
    (node) => node.dataset.messageId === cursor.last,
  );
  const fresh = [];
  for (const [i, node] of messages.entries()) {
    const id = node.dataset.messageId;
    if (!id || cursor.seen.has(id)) continue;
    // A history row may have an ID long before Meet renders its body.
    if (i <= last || (cursor.last && last < 0)) {
      cursor.seen.add(id);
      continue;
    }
    const row = readRow(node);
    if (!row && !settling) continue;
    cursor.seen.add(id);
    if (!row) continue;
    const self =
      node.dataset.isSelf ?? node.closest?.("[data-is-self]")?.dataset?.isSelf;
    const echo =
      self !== "false" &&
      (row.bot || /^(you|você|participant)$/i.test(row.speaker)) &&
      cursor.sent.delete(row.body.trim());
    // On an invited call the first acknowledgement marks where live replies
    // start, even when the history itself only appears several seconds later.
    if (echo && row.body.trim() === cursor.welcome) delete cursor.welcome;
    if ((settling || cursor.welcome) && !echo) continue;
    if (echo) {
      row.bot = true;
      row.speaker = "Folio";
    }
    fresh.push(row);
  }
  if (messages.length && cursor.seen.has(messages.at(-1).dataset.messageId))
    cursor.last = messages.at(-1).dataset.messageId;
  return fresh;
}

// Runs synchronously in the admitted tab, after reading chat. If Meet enables
// Send asynchronously, resume on the next live poll, never on a detached timer.
export function sendNotice(text, lastAttempt) {
  const cursor = window.folioChat;
  if (cursor?.readyAt == null) return false;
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
  const panel = field.closest(
    'form,section,[data-panel-id],[role="complementary"],[role="region"],[role="dialog"]',
  );
  const findSend = (scope) =>
    [...scope.querySelectorAll('button,[role="button"]')].filter(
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
  let buttons = [];
  let scope = panel || field.parentElement;
  // Some layouts wrap the textarea separately from its Send button.
  for (let i = 0; i < 4 && scope && scope !== document.body; i++) {
    buttons = findSend(scope);
    if (panel || buttons.length) break;
    scope = scope.parentElement;
  }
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
  if (
    Date.now() < cursor.readyAt ||
    send.disabled ||
    send.getAttribute("aria-disabled") === "true"
  ) {
    if (lastAttempt) {
      delete cursor.draft;
      fill("");
    }
    return false;
  }
  delete cursor.draft;
  cursor.sent.add(text);
  send.click();
  return true;
}
