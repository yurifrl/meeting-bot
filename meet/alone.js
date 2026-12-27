export function aloneTimer(env = {}) {
  const minutes = Number(env.FOLIO_MEET_ALONE_MINUTES);
  const timeoutMs = (minutes > 0 && minutes <= 1440 ? minutes : 5) * 60_000;
  let aloneSince;
  return (otherParticipants, nowMs = Date.now()) => {
    if (otherParticipants !== false) {
      aloneSince = undefined;
      return false;
    }
    aloneSince ??= nowMs;
    return nowMs - aloneSince >= timeoutMs;
  };
}
