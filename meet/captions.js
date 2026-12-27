// Runs only in the Listener's admitted Meet tab. Meet rewrites the same
// caption as words arrive. Wait for a pause before emitting a speech segment.
export function readCaptions(stop = false) {
  const now = Date.now();
  const settleMs = 1800;
  const state = (window.folioCaptions ??= {
    rows: new Map(),
    next: 0,
    opened: false,
  });
  const panel = document.querySelector(
    '[role="region"][aria-label="Legendas"],[role="region"][aria-label="Captions"]',
  );
  if (!panel && !stop && now >= state.next) {
    const controls = [
      ...document.querySelectorAll('button,[role="button"],[role="menuitem"]'),
    ].filter(
      (b) =>
        b.getClientRects().length &&
        !b.disabled &&
        !b.closest("[data-message-id]"),
    );
    const find = (re) =>
      controls.find((button) =>
        [button.ariaLabel, button.dataset.tooltip, button.innerText].some(
          (s) => s && re.test(s.trim()),
        ),
      );
    const enable = find(/^(ativar legendas|turn on captions)(?:\s*\(c\))?$/i);
    if (enable) {
      enable.click();
      state.opened = false;
      state.next = now + 8000;
    } else if (state.opened) {
      state.opened = false;
      state.next = now + 30000;
    } else {
      const menu = find(/^(legendas e tradução|captions and translation)$/i);
      menu?.click();
      state.opened = !!menu;
      state.next = now + (menu ? 500 : 10000);
    }
  }

  // Only read speaker/text rows that belong directly to the caption region.
  // In particular, never interpret chat or a toolbar label as speech.
  const rows = [...(panel?.children || [])].slice(-20);
  for (const row of rows) {
    if (row.children.length !== 2 || row.closest("[data-message-id]")) continue;
    const [header, body] = row.children;
    const speaker = header.querySelector("span")?.innerText?.trim();
    const text = body.innerText?.trim();
    if (!speaker || !text || speaker.length > 200 || text.length > 8000)
      continue;
    let prior = state.rows.get(row);
    // Meet can replace the DOM node while keeping the same utterance.
    // Carry its cursor across the redraw so commands can't run twice.
    if (!prior) {
      for (const [node, line] of state.rows) {
        if (
          !rows.includes(node) &&
          line.speaker === speaker &&
          text.startsWith(line.text)
        ) {
          state.rows.delete(node);
          state.rows.set(row, line);
          prior = line;
          break;
        }
      }
    }
    if (prior?.speaker === speaker && prior.text === text) continue;
    // Meet can reuse the same element for another sentence minutes later.
    // Remember the pause across the partial words of that new sentence.
    const sameSpeaker = prior?.speaker === speaker;
    state.rows.set(row, {
      speaker,
      text,
      since: now,
      capturedAt:
        sameSpeaker && prior.text !== prior.sent ? prior.capturedAt : now,
      sent: sameSpeaker ? prior.sent : "",
      afterPause:
        sameSpeaker && (prior.afterPause || now - prior.since >= 2 * settleMs),
    });
  }
  function unsent(line) {
    if (!line.sent) return line.text;
    // Meet may revise punctuation, capitalization or accents on text it
    // already showed. Compare words, keeping the original text for storage.
    const words = (s) => [...s.matchAll(/[\p{L}\p{M}\p{N}]+/gu)];
    const fold = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    const before = words(line.sent);
    const current = words(line.text);
    for (let i = 0; i < before.length; i++) {
      if (!current[i]) return "";
      if (fold(before[i][0]) !== fold(current[i][0]))
        return line.afterPause ? line.text : "";
    }
    const next = current[before.length];
    return next ? line.text.slice(next.index) : "";
  }
  const result = [];
  for (const [node, line] of state.rows) {
    const ended = stop || !rows.includes(node);
    if (!ended && now - line.since < settleMs) continue;
    if (ended) state.rows.delete(node);
    const text = line.text === line.sent ? "" : unsent(line);
    line.afterPause = false;
    line.sent = line.text;
    if (text)
      result.push({ speaker: line.speaker, text, capturedAt: line.capturedAt });
  }
  return result;
}
