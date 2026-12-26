import RFB from "/vnc.js";

const reconnect = document.querySelector("button");
reconnect.onclick = () => location.reload();
try {
  const res = await fetch("credentials", {
    method: "POST",
    headers: { "X-Studio": "1" },
    body: "{}",
  });
  if (!res.ok) throw Error("Desktop unavailable");
  const socket = new URL("screen", location.href);
  socket.protocol = "wss:";
  const viewer = new RFB(document.querySelector("#screen"), socket.href, {
    credentials: await res.json(),
    shared: true,
  });
  viewer.scaleViewport = true;
  viewer.clipViewport = false;
  viewer.addEventListener("disconnect", () => {
    reconnect.hidden = false;
  });
  window.addEventListener("pagehide", () => viewer.disconnect(), {
    once: true,
  });
} catch {
  reconnect.hidden = false;
}
