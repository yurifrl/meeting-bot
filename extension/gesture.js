import { isInvitation } from "../meet/invitation.js";

// Require a local send gesture. Chat history, other participants and page
// scripts alone cannot authorize a new invitation.
export function sending(event, field) {
  if (
    !event.isTrusted ||
    !field ||
    field.disabled ||
    field.readOnly ||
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
  return (
    event.type === "click" &&
    !!button &&
    !button.disabled &&
    button.getAttribute("aria-disabled") !== "true" &&
    !!panel?.contains(button) &&
    /^(send( (a )?message( to everyone)?)?|enviar( (uma )?mensagem( para todos)?)?)$/i.test(
      button.ariaLabel || button.dataset.tooltip || "",
    )
  );
}

export function confirmation(messages, before, body, parse) {
  const anchor = before.at(-1);
  const index = anchor
    ? messages.findIndex((n) => n.dataset.messageId === anchor)
    : -1;
  if (anchor && index < 0) return;
  for (const node of messages.slice(index + 1)) {
    if (
      before.includes(node.dataset.messageId) ||
      node.closest("[data-is-self]")?.dataset.isSelf === "false"
    )
      continue;
    const row = parse(node, "You");
    // Some Meet layouts omit sender metadata on the local participant's rows.
    if (row?.body.trim() === body && (row.bot || row.speaker === "Participant"))
      return row.event;
  }
}
