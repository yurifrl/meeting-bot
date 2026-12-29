import { isInvitation } from "../meet/invitation.js";
const home = "https://folio.syscd.space";
const secure = chrome.storage.local.setAccessLevel({
  accessLevel: "TRUSTED_CONTEXTS",
});

async function receive(message, sender) {
  await secure;
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab)
    return;
  const url = new URL(sender.url);
  if (
    url.origin === home &&
    url.pathname === "/invitations" &&
    message.type === "pair" &&
    /^[A-Za-z0-9_-]{43}$/.test(message.token)
  ) {
    await chrome.storage.local.set({ token: message.token });
    return "paired";
  }
  if (
    url.origin !== "https://meet.google.com" ||
    message.type !== "invite" ||
    !/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(url.pathname) ||
    !isInvitation(message.body)
  )
    return;
  const { token } = await chrome.storage.local.get("token");
  if (!token) return "pair";
  const response = await fetch(home + "/meet-invite", {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
    body: JSON.stringify({
      code: url.pathname.slice(1),
      event: message.event,
      body: message.body,
      sent: Date.now(),
    }),
    signal: AbortSignal.timeout(15000),
  });
  return (await response.json()).state;
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  receive(message, sender).then(reply, () => reply("failed"));
  return true;
});
