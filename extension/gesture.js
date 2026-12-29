import { readChatRow } from "../meet/chat.js";
import { isInvitation } from "../meet/invitation.js";

// Require a local send gesture. Chat history, other participants and page
// scripts alone cannot authorize a new invitation.
export function sending(event, field) {
  if (
    !event.isTrusted ||
    event.defaultPrevented ||
    !field ||
    field.disabled ||
    field.readOnly ||
    field.getAttribute("aria-disabled") === "true" ||
    field.closest("[data-message-id]") ||
    !field.getClientRects().length ||
    !isInvitation(field.value) ||
    field.value.length > 64
  )
    return false;
  if (event.type === "keydown")
    return (
      event.target === field &&
      event.key === "Enter" &&
      !(
        event.repeat ||
        event.isComposing ||
        event.shiftKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      )
    );
  const button = event.target?.closest?.("button,[role=button]");
  if (
    event.type !== "click" ||
    !button ||
    !button.getClientRects().length ||
    button.disabled ||
    button.getAttribute("aria-disabled") === "true" ||
    button.closest("[data-message-id]")
  )
    return false;
  let panel = field.closest(
    "form,section,[data-panel-id],[role=complementary],[role=region],[role=dialog]",
  );
  if (!panel) {
    let scope = field.parentElement;
    for (
      let i = 0;
      i < 4 && scope && scope !== document.body;
      i++, scope = scope.parentElement
    ) {
      if (scope.contains(button)) {
        panel = scope;
        break;
      }
    }
  }
  const label = button.ariaLabel || button.dataset.tooltip || button.innerText;
  return (
    !!panel?.contains(button) &&
    /^(send( (a )?message( to everyone)?)?|enviar( (uma )?mensagem( para todos)?)?)$/i.test(
      label?.trim() || "",
    )
  );
}

export function confirmation(messages, before, body) {
  const anchor = before.at(-1);
  const index = anchor
    ? messages.findIndex((n) => n.dataset.messageId === anchor)
    : -1;
  if (anchor && index < 0) return;
  for (const node of messages.slice(index + 1)) {
    if (
      before.includes(node.dataset.messageId) ||
      !node.getClientRects().length
    )
      continue;
    const self = node.closest("[data-is-self]")?.dataset.isSelf;
    const row = readChatRow(node, "You", null);
    // Meet can omit the author's label on a local echo. A display name
    // such as "You" or "Participant" never proves a row belongs to us.
    if (
      row?.body.trim() === body &&
      (self === "true" || (self == null && row.speaker === null))
    )
      return row.event;
  }
}
