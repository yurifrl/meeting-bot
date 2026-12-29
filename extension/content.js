import { sending, confirmation } from "./gesture.js";

const feedback = {
  requested: "Invitation sent. Check Meet for the admission request.",
  pending:
    "Folio is still trying to join. Check Meet for the admission request.",
  active: "Folio is already in this meeting.",
  duplicate: "Folio already received this invitation.",
  pair: "Pair this browser at folio.syscd.space/invitations first.",
  busy: "Several invitations were sent. Try again in a minute.",
  disabled:
    "Google Meet is disabled in Folio. Check the server's Google account settings.",
  invalid:
    "Folio rejected the invitation. Check your device clock and send it again.",
  forbidden:
    "Folio denied the invitation. Check the extension and pair this browser again.",
  failed:
    "Could not confirm delivery. Check your tailnet connection and Folio's status.",
  unsent: "Meet did not confirm your message. Folio was not invited.",
};
// Meet can change rooms without replacing the document. Never display the
// previous room's response, or overwrite feedback for a newer invitation.
let latest;
function reset() {
  latest?.notice?.remove();
  latest = undefined;
}
window.navigation?.addEventListener("currententrychange", () => {
  if (latest?.path !== location.pathname) reset();
});
window.addEventListener("pagehide", reset);

function notify(request, state) {
  if (latest !== request || location.pathname !== request.path) return;
  const message = document.createElement("div");
  message.setAttribute("role", "status");
  message.style.cssText =
    "position:fixed;z-index:2147483647;left:16px;bottom:88px;max-width:310px;padding:12px 16px;background:#12533e;color:white;border-radius:10px;font:14px/1.5 system-ui;pointer-events:none";
  message.textContent = feedback[state] || feedback.failed;
  request.notice = message;
  document.body.append(message);
  setTimeout(() => message.remove(), 7000);
}
const rows = () => [
  ...document.querySelectorAll(
    '[data-message-id]:not(button):not([role="button"])',
  ),
];
function onSend(event) {
  if (
    (event.type === "keydown" && event.key !== "Enter") ||
    !/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(location.pathname)
  )
    return;
  const fields = [
    ...document.querySelectorAll("textarea[data-panel-focus-target]"),
  ].filter((field) => field.getClientRects().length);
  if (fields.length !== 1) return;
  const [field] = fields;
  if (!sending(event, field)) return;
  reset();
  const request = { path: location.pathname };
  latest = request;
  const before = rows().map((n) => n.dataset.messageId);
  const body = field.value.trim();
  const deadline = Date.now() + 8000;
  let cleared = false;
  const observe = () => {
    cleared ||= !field.value.trim();
  };
  field.addEventListener("input", observe);
  queueMicrotask(observe);
  function finish() {
    clearInterval(check);
    field.removeEventListener("input", observe);
  }
  const check = setInterval(() => {
    if (latest !== request || location.pathname !== request.path)
      return finish();
    if (Date.now() >= deadline || !field.isConnected) {
      finish();
      notify(request, "unsent");
      return;
    }
    observe();
    const id = cleared && confirmation(rows(), before, body);
    if (!id) return;
    finish();
    chrome.runtime.sendMessage({ type: "invite", body, event: id }).then(
      (state) => notify(request, state),
      () => notify(request, "failed"),
    );
  }, 100);
}
window.addEventListener("keydown", onSend, true);
window.addEventListener("click", onSend, true);
