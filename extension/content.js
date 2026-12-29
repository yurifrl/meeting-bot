import { readChatRow } from "../meet/chat.js";
import { sending, confirmation } from "./gesture.js";

const feedback = {
  requested: "Invitation sent. Check Meet for the admission request.",
  active: "Folio already has a connection to this meeting.",
  duplicate: "Folio already received this invitation.",
  pair: "Pair this browser at folio.syscd.space/invitations first.",
  busy: "Several invitations were sent. Try again in a minute.",
  failed: "Could not invite Folio. Check your connection to the tailnet.",
  unsent: "Meet did not confirm your message. Folio was not invited.",
};
function notify(state) {
  const message = document.createElement("div");
  message.setAttribute("role", "status");
  message.style.cssText =
    "position:fixed;z-index:2147483647;left:16px;bottom:88px;max-width:310px;padding:12px 16px;background:#12533e;color:white;border-radius:10px;font:14px/1.5 system-ui;pointer-events:none";
  message.textContent = feedback[state] || feedback.failed;
  document.body.append(message);
  setTimeout(() => message.remove(), 7000);
}
const rows = () => [
  ...document.querySelectorAll(
    '[data-message-id]:not(button):not([role="button"])',
  ),
];
let checking = false;
function onSend(event) {
  if (checking || !/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(location.pathname))
    return;
  const field = document.querySelector("textarea[data-panel-focus-target]");
  if (!sending(event, field)) return;
  const before = rows().map((n) => n.dataset.messageId);
  const path = location.pathname;
  const body = field.value.trim();
  const deadline = Date.now() + 8000;
  checking = true;
  let cleared = false;
  const observe = () => {
    cleared ||= !field.value.trim();
  };
  field.addEventListener("input", observe);
  queueMicrotask(observe);
  function finish() {
    clearInterval(check);
    field.removeEventListener("input", observe);
    checking = false;
  }
  const check = setInterval(() => {
    if (
      Date.now() >= deadline ||
      location.pathname !== path ||
      !field.isConnected
    ) {
      finish();
      notify("unsent");
      return;
    }
    observe();
    const id = cleared && confirmation(rows(), before, body, readChatRow);
    if (!id) return;
    finish();
    chrome.runtime
      .sendMessage({ type: "invite", body, event: id })
      .then(notify, () => notify("failed"));
  }, 100);
}
window.addEventListener("keydown", onSend, true);
window.addEventListener("click", onSend, true);
