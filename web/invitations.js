document.querySelector("#revoke").onclick = async () => {
  if (!confirm("Revoke invitation access for all paired browsers?")) return;
  const result = await fetch("/invitation-devices", {
    method: "POST",
    headers: { "X-Studio": "1", "Content-Type": "application/json" },
    body: JSON.stringify({ op: "revoke" }),
  });
  document.querySelector("output").textContent = result.ok
    ? "All browsers revoked. Reload to pair again."
    : "Sign in and try again.";
};
