if (location.pathname === "/invitations") {
  const pair = document.getElementById("pairBrowser");
  if (pair) {
    pair.disabled = false;
    pair.onclick = async (event) => {
      if (!event.isTrusted) return;
      const note = document.querySelector("output");
      pair.disabled = true;
      try {
        const response = await fetch("/invitation-devices", {
          method: "POST",
          headers: { "X-Studio": "1", "Content-Type": "application/json" },
          body: JSON.stringify({ op: "pair" }),
          redirect: "error",
        });
        if (!response.ok) throw Error();
        const { token } = await response.json();
        if (
          (await chrome.runtime.sendMessage({ type: "pair", token })) !==
          "paired"
        )
          throw Error();
        note.textContent =
          "Paired for 30 days. Reopen your Meet tab and send @folio join meeting.";
      } catch {
        note.textContent = "Could not pair. Sign in to Folio and try again.";
        pair.disabled = false;
      }
    };
  }
}
