// This is the explicit invitation protocol. All computer tasks go to the active AI.
export function isInvitation(text) {
  return (
    typeof text === "string" && /^@folio\s+join\s+meeting$/i.test(text.trim())
  );
}
