import { voiceRecorder } from "./voice.js";

const $ = (s) => document.querySelector(s);
const el = (tag, text) => {
  const n = document.createElement(tag);
  n.textContent = text;
  return n;
};
let m,
  editing,
  drag,
  toastTimer,
  newestMeeting,
  listKey = "",
  docKey = "",
  feedKey = "",
  nameKey = "",
  stale = false,
  refreshing;
function toast(t) {
  $("output").hidden = false;
  $("output").textContent = t;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("output").hidden = true), 4000);
}
window.onunhandledrejection = (e) => toast(e.reason.message);
function setStale(value) {
  if (stale === value) return;
  stale = value;
  $("#syncWarning").hidden = !stale;
  for (const button of document.querySelectorAll(
    "#end, #edit, #add, #confirm, #extra",
  ))
    button.disabled = stale;
  // Keep pending controls' disabled states and iframe sessions intact.
  for (const panel of document.querySelectorAll(
    "#live, #desktopPanel, #board, #input, #startCall",
  ))
    panel.inert = stale;
  if (m) renderMeetTools();
}
async function api(path, data, signal) {
  const r = await fetch(
    "/" + path,
    data === undefined
      ? { cache: "no-store", signal: AbortSignal.timeout(6000) }
      : {
          method: "POST",
          signal,
          headers: {
            "X-Studio": "1",
            ...(m?.connection.listener && /\/(tool|voice)$/.test(path)
              ? { "X-Folio-Listener": m.connection.listener }
              : {}),
          },
          body: data instanceof Blob ? data : JSON.stringify(data),
        },
  );
  if (r.status === 401) location.replace("/login");
  if (!r.ok) {
    const error = Error((await r.text()).slice(0, 120) || "Request failed");
    error.status = r.status;
    throw error;
  }
  return r.json();
}
// Retry reads only. A failed write may already have reached the server.
async function read(path) {
  let delay = 1200;
  for (;;) {
    try {
      return await api(path);
    } catch (error) {
      if (
        error.status &&
        error.status < 500 &&
        ![408, 429].includes(error.status)
      )
        throw error;
      setStale(true);
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 10000);
    }
  }
}
const post = (op, data = {}) => api(m.id + "/" + op, data);
const time = (ms) =>
  [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60]
    .map((t) => String(t).padStart(2, "0"))
    .join(":");
function dialog(title, value, extra, save, alt) {
  const d = $("#editor");
  $("#editor h2").textContent = title;
  $("#value").value = value;
  $("#extra").hidden = extra === "Cancel";
  $("#extra").textContent = extra;
  $("#extra").onclick = () => {
    d.close();
    return alt();
  };
  $("#dialogForm").onsubmit = (e) => {
    e.preventDefault();
    const v = $("#value").value.trim();
    if (v) {
      d.close();
      return save(v);
    }
  };
  $("#dismiss").onclick = () => d.close();
  d.showModal();
  $("#value").select();
}
const form = $("#newForm");
const voice = voiceRecorder($("#voicePanel"), (id, wav) =>
  api(id + "/voice", wav, AbortSignal.timeout(115000)),
);
const directMeet = new URLSearchParams(location.search).get("new") === "meet";
const { localCalls, meetOnly, desktops, admin, google } = await read("runtime");
function updateForm() {
  const meet =
    localCalls &&
    (form.elements.link.required || form.elements.link.value.trim());
  form.elements.title.required = !meet;
  $("#titleLabel").textContent = meet
    ? "Meeting title (optional)"
    : "Meeting title";
  $("#startCall").textContent = meet
    ? "Join and transcribe"
    : desktops
      ? "Create meeting"
      : localCalls
        ? "Start local call"
        : "Create workspace";
}
$("#new").onclick = () => {
  voice.discard();
  $("#explain").textContent = "";
  updateForm();
  $("#createDialog").showModal();
};
$("#back").onclick = () => $("#createDialog").close();
$("#meetLink").hidden = !localCalls || (admin && !google);
if (admin) {
  $("footer").textContent = "Folio · Administration";
  $("#logout").hidden = false;
  $("#inviteSettings").hidden = !desktops;
  $("#meetLink small").textContent =
    "Leave blank for a desktop only. Get consent before transcribing.";
}
if (meetOnly) {
  form.elements.link.required = true;
  $("#meetLink").firstChild.textContent = "Google Meet link";
  $("#meetLink small").textContent =
    "Get everyone’s consent before transcribing.";
  $("footer").textContent =
    location.protocol === "https:"
      ? "Private · Tailscale"
      : "Private · Google Meet";
}
form.oninput = () => {
  $("#explain").textContent = "";
  updateForm();
};
if (!localCalls) {
  $("#macMeet").hidden = location.port === "4781";
  $("footer").textContent = "Folio · Self-hosted";
}
form.onsubmit = async (e) => {
  e.preventDefault();
  if ($("#startCall").disabled || stale) return;
  const link = form.elements.link.value.trim();
  const title =
    form.elements.title.value.trim() ||
    (link ? "Google Meet · " + new Date().toLocaleString() : "");
  if (!title) {
    $("#explain").textContent = "Enter a meeting title.";
    return;
  }
  $("#startCall").disabled = true;
  $("#explain").textContent = link
    ? "Sending join request…"
    : "Creating workspace…";
  try {
    location.hash = await api(
      "meetings",
      { title, live: localCalls, link },
      AbortSignal.timeout(15000),
    );
    $("#createDialog").close();
  } catch (e) {
    $("#explain").textContent =
      e.name === "TimeoutError"
        ? "No response from Folio. Check your meetings before retrying."
        : e.message;
  } finally {
    $("#startCall").disabled = false;
  }
};
const changeMeeting = $("#changeMeeting");
const changeDialog = $("#changeMeetingDialog");
const changeLink = $("#changeMeetingLink");
const changeStatus = $("#changeMeetingStatus");
const saveMeeting = $("#saveMeeting");
const cancelChange = $("#cancelMeetingChange");
let previousLink;
let savingLink = false;

function renderMeetingChange() {
  changeMeeting.hidden =
    !admin ||
    !desktops ||
    !google ||
    !localCalls ||
    m.closed ||
    m.source !== "local";
  changeMeeting.textContent = m.googleMeet ? "Change meeting" : "Add Meet link";
  changeMeeting.disabled =
    stale ||
    savingLink ||
    $("#connect").disabled ||
    pendingTool?.name === "leave";
  if (!changeDialog.open || savingLink) return;
  const changed = (m.meetLink ?? null) !== previousLink;
  const moving = m.googleMeet && m.connection.active;
  saveMeeting.disabled = changeMeeting.disabled || m.closed || changed;
  saveMeeting.textContent = moving ? "Move bot" : "Save link";
  let hint = "The desktop and history stay here. ";
  if (m.closed) hint = "This meeting has ended.";
  else if (changed)
    hint = "The link changed elsewhere. Reopen this form to see the latest link.";
  else if (stale) hint = "Waiting for Folio to reconnect…";
  else if (moving) {
    hint += "Folio leaves this call and joins the new one.";
    if (["sharing", "starting"].includes(m.connection.presentation?.state))
      hint += " Sharing stops. Choose Share screen to present again.";
  } else hint += "Save the link, then choose Join Meet when ready.";
  $("#changeMeetingHint").textContent = hint;
}
changeMeeting.onclick = () => {
  if (changeMeeting.disabled || changeMeeting.hidden) return;
  voice.discard();
  previousLink = m.meetLink ?? null;
  changeLink.value = previousLink ?? "";
  changeStatus.textContent = "";
  $("#changeMeetingTitle").textContent = changeMeeting.textContent;
  changeDialog.showModal();
  renderMeetingChange();
  changeLink.select();
};
cancelChange.onclick = () => changeDialog.close();
changeDialog.oncancel = (event) => {
  if (savingLink) event.preventDefault();
};
changeDialog.onclose = () => (changeLink.value = "");
changeLink.oninput = () => (changeStatus.textContent = "");
$("#changeMeetingForm").onsubmit = async (event) => {
  event.preventDefault();
  if (saveMeeting.disabled || savingLink || stale) return;
  const link = changeLink.value.trim();
  if (!link) {
    changeStatus.textContent = "Enter a Google Meet link.";
    changeLink.focus();
    return;
  }
  savingLink = saveMeeting.disabled = true;
  cancelChange.disabled = changeLink.readOnly = true;
  changeStatus.textContent = m.connection.active
    ? "Moving Folio…"
    : "Saving link…";
  renderMeetTools();
  try {
    await api(
      m.id + "/change-meeting",
      { link, previous: previousLink },
      AbortSignal.timeout(60000),
    );
    changeDialog.close();
    // A poll started before the move may still return the old call.
    if (refreshing) await refreshing;
    await refresh();
  } catch (error) {
    if (!changeDialog.open) throw error;
    changeStatus.textContent = error.status
      ? error.message
      : "Could not confirm the change. Check the current link before retrying.";
  } finally {
    savingLink = cancelChange.disabled = changeLink.readOnly = false;
    renderMeetTools();
  }
};
$("#mobile").onchange = (e) => {
  if (e.target.value === "new") {
    $("#new").click();
    e.target.value = m?.id || "";
  } else location.hash = e.target.value;
};
window.onhashchange = () => location.reload();
$("#copy").onclick = async () => {
  await navigator.clipboard.writeText(location.href);
  toast(meetOnly ? "Private link copied" : "Local link copied");
};
$("#end").onclick = async () => {
  voice.discard();
  if (
    confirm(
      desktops
        ? m.desktop === "stopped"
          ? "End this meeting? Your notes and transcript will remain available."
          : "End this meeting and remove its temporary desktop? Unsaved desktop files will be lost."
        : m.googleMeet
          ? "Disconnect Folio from Meet and finish the transcript?"
          : "End this session and disconnect both bots? Notes and canvas will become read-only.",
    )
  ) {
    await post("close");
    location.reload();
  }
};
$("#export").onclick = () => {
  const a = el("a", "");
  const { meetLink, chat, ...workspace } = m;
  const { listener, ...connection } = m.connection;
  workspace.connection = connection;
  if (chat) workspace.chat = chat.map(({ code, ...message }) => message);
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify(workspace, null, 2)], { type: "application/json" }),
  );
  a.download = "folio-" + m.id + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};
$("#upload input").onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > 16000000) return toast("Choose a clip under 16 MB");
  const label = $("#upload").firstChild;
  label.textContent = "Transcribing on this machine…";
  e.target.disabled = true;
  try {
    const result = await post("audio", file);
    toast(result.count + " segments saved");
    refresh();
  } finally {
    label.textContent = "＋ Transcribe audio locally";
    e.target.disabled = false;
    e.target.value = "";
  }
};
$("#edit").onclick = async () => {
  if (!editing) {
    editing = m.docs.notes;
    $("#draft").value = editing.content;
    $("#draft").hidden = false;
    $("#cancel").hidden = false;
    $("#notes").hidden = true;
    $("#edit").textContent = "Save";
    $("#draft").focus();
    return;
  }
  await post("notes", {
    revision: editing.revision,
    content: $("#draft").value,
  });
  $("#cancel").click();
  refresh();
};
$("#cancel").onclick = () => {
  editing = null;
  $("#draft").hidden = true;
  $("#cancel").hidden = true;
  $("#notes").hidden = false;
  $("#edit").textContent = "Edit notes";
};
function saveCanvas(doc, content) {
  return post("canvas", { content, revision: doc.revision }).finally(() => {
    docKey = "";
    refresh();
  });
}
$("#add").onclick = () => {
  const d = m.docs.canvas;
  dialog(
    "Add block",
    "",
    "Cancel",
    (label) => saveCanvas(d, [...d.content, { label, x: 38, y: 60 }]),
    () => {},
  );
};
function draw(d) {
  const board = $("#board"),
    svg = $("#board svg");
  board.replaceChildren(svg);
  svg.replaceChildren();
  const blocks = d.content;
  function connect() {
    svg.replaceChildren();
    for (let i = 1; i < blocks.length; i++) {
      const line = document.createElementNS(svg.namespaceURI, "line");
      for (const [j, n] of [blocks[i - 1], blocks[i]].entries()) {
        line.setAttribute("x" + (j + 1), n.x + 12 + "%");
        line.setAttribute("y" + (j + 1), (n.y * board.clientHeight) / 100 + 24);
      }
      line.setAttribute("stroke", "#869a87");
      line.setAttribute("stroke-width", 2);
      svg.append(line);
    }
  }
  blocks.forEach((node, i) => {
    const b = el("button", node.label);
    board.append(b);
    function place() {
      b.style.left = node.x + "%";
      b.style.top = node.y + "%";
    }
    place();
    b.disabled = m.closed;
    b.onpointerdown = (e) => {
      b.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, y: e.clientY, left: node.x, top: node.y };
    };
    b.onpointermove = (e) => {
      if (!drag || !b.hasPointerCapture(e.pointerId)) return;
      const dx = e.clientX - drag.x,
        dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) < 4) return;
      drag.moved = true;
      node.x = Math.max(
        0,
        Math.min(76, drag.left + (dx / board.clientWidth) * 100),
      );
      node.y = Math.max(
        0,
        Math.min(
          100 - (b.offsetHeight / board.clientHeight) * 100,
          drag.top + (dy / board.clientHeight) * 100,
        ),
      );
      place();
      connect();
    };
    b.onpointercancel = () => {
      drag = null;
      docKey = "";
    };
    b.onpointerup = () => {
      const moved = drag?.moved;
      drag = null;
      if (moved) return saveCanvas(d, blocks);
      rename();
    };
    function rename() {
      dialog(
        "Edit block",
        node.label,
        "Remove",
        (label) =>
          saveCanvas(
            d,
            blocks.map((n, k) => (k === i ? { ...n, label } : n)),
          ),
        () =>
          saveCanvas(
            d,
            blocks.filter((_, k) => k !== i),
          ),
      );
    }
    b.onclick = (e) => {
      if (!e.detail) rename();
    };
  });
  connect();
}
const frame = $("#room");
window.addEventListener("message", (e) => {
  if (
    e.source === frame.contentWindow &&
    e.origin === location.origin &&
    Number.isFinite(e.data?.height)
  )
    frame.style.height = Math.min(1600, e.data.height + 6) + "px";
});
$("#connect").onclick = async () => {
  $("#connect").disabled = true;
  renderMeetingChange();
  try {
    frame.hidden = true;
    frame.removeAttribute("src");
    await api(
      m.id + (m.googleMeet || m.connection.active ? "/retry" : "/connect"),
      { previous: m.meetLink },
      AbortSignal.timeout(30000),
    );
    await refresh();
  } finally {
    $("#connect").disabled = false;
    renderMeetingChange();
  }
};
let pendingTool;
const meetTools = $("#meetTools");
function renderMeetTools() {
  renderMeetingChange();
  $("#connectRow").inert = savingLink;
  const { active, admitted, presentation, freefall } = m.connection;
  meetTools.hidden =
    !admin ||
    !desktops ||
    !m.googleMeet ||
    m.closed ||
    savingLink ||
    !active ||
    !admitted ||
    presentation?.state === "closed";
  const available =
    !meetTools.hidden &&
    !stale &&
    pendingTool?.name !== "leave" &&
    freefall?.state &&
    !["off", "unconfigured"].includes(freefall.state) &&
    !["off", "unconfigured"].includes(desktopSwitch);
  voice.show(available ? m.id : null, freefall?.ignoredVoice);
  if (meetTools.hidden) return;
  const share = $("#shareScreen");
  const stop = $("#stopSharing");
  const leave = $("#leaveMeet");
  const state = presentation?.state;
  const pending = pendingTool?.name;
  const starting =
    state === "starting" ||
    pending === "share_screen" ||
    freefall?.sharePending;
  const stopping = state === "stopping" || pending === "stop_sharing";
  const leaving = pending === "leave";
  share.hidden = state === "sharing" || stopping;
  stop.hidden =
    !starting && !stopping && state !== "sharing" && state !== "error";
  share.disabled = stale || starting || stopping || leaving;
  stop.disabled = stale || stopping || leaving;
  leave.disabled = stale || leaving;
  share.textContent = starting ? "Starting…" : "Share screen";
  stop.textContent = stopping ? "Stopping…" : "Stop sharing";
  leave.textContent = leaving ? "Leaving…" : "Leave Meet";
  $("#meetTasks").hidden = !available || freefall.state !== "ready";
  const message = [
    presentation?.error || (state === "sharing" && "Desktop visible in Meet"),
    freefall?.audio?.source === "desktop" && "Speech decoded on desktop",
    freefall?.message ||
      (freefall?.owner === "desktop"
        ? "Freefall on desktop"
        : freefall?.owner === "meeting" && "Meeting AI"),
  ]
    .filter(Boolean)
    .join(" · ");
  const status = $("#meetToolStatus");
  if (status.textContent !== message) status.textContent = message;
}
meetTools.onclick = async (event) => {
  const button = event.target.closest("button");
  if (!button || button.hidden || button.disabled || meetTools.hidden) return;
  // Stop or leave can supersede a share request while its desktop starts.
  const request = { name: button.value };
  pendingTool = request;
  renderMeetTools();
  try {
    await post("tool", request);
    if (pendingTool === request) await refresh();
  } catch (error) {
    if (pendingTool === request) throw error;
  } finally {
    if (pendingTool === request) {
      pendingTool = null;
      renderMeetTools();
    }
  }
};
const desktop = $("#desktop");
const toggle = $("#freefallToggle");
const command = $("#freefallCommand");
const result = $("#freefallResult");
const run = $("#freefallRun");
let desktopSwitch = "disconnected";
function freefallState(state) {
  const ready = state === "on";
  const enabled = ready || state === "unconfigured";
  // TailRemote reports the switch state after decoding its first frame.
  desktopSwitch = state;
  renderMeetTools();
  $("#freefall").hidden = state === "disconnected";
  toggle.disabled = false;
  toggle.textContent = enabled ? "Freefall on" : "Freefall off";
  toggle.setAttribute("aria-checked", String(enabled));
  $("#freefallControls").hidden = !enabled;
  $("#freefallPrivacy").hidden = !ready;
  $("#feed").toggleAttribute("data-freefall", ready);
  run.disabled = command.disabled = !ready;
  if (state === "off") command.value = "";
  result.textContent =
    state === "unconfigured"
      ? "Freefall needs a vision model and API key. You can still control the desktop manually."
      : "";
}
function requestFreefall(request) {
  desktop.contentWindow.postMessage({ freefall: request }, location.origin);
}
toggle.onclick = () => {
  toggle.disabled = true;
  requestFreefall(
    toggle.getAttribute("aria-checked") === "true" ? "off" : "on",
  );
};
$("#freefall").onsubmit = (event) => {
  event.preventDefault();
  if (run.disabled || !command.value.trim()) return;
  run.disabled = command.disabled = true;
  result.textContent = "Freefall is working on the desktop…";
  requestFreefall("run " + command.value.trim());
};
window.addEventListener("message", (event) => {
  if (
    !desktop.hasAttribute("src") ||
    event.source !== desktop.contentWindow ||
    event.origin !== location.origin
  )
    return;
  const status = event.data?.freefall;
  if (["on", "off", "unconfigured", "disconnected"].includes(status))
    return freefallState(status);
  if (desktopSwitch !== "on" || !run.disabled) return;
  run.disabled = command.disabled = false;
  if (status === "done") command.value = "";
  result.textContent =
    {
      done: "Freefall completed the task.",
      unsupported: "Enter a desktop task of up to 1,000 characters.",
      busy: "Freefall is busy. Try again.",
      blocked: "Freefall could not safely perform that task.",
      timeout: "Freefall timed out. Check the desktop before trying again.",
      stopped: "Freefall stopped the task.",
    }[status] ?? "Freefall could not confirm completion. Check the desktop.";
});
$("#expandDesktop").onclick = () => desktop.requestFullscreen();
$("#startDesktop").onclick = async () => {
  $("#startDesktop").disabled = true;
  try {
    await post("start-desktop");
    await refresh();
  } finally {
    $("#startDesktop").disabled = false;
  }
};
const desktopLabels = {
  checking: "Checking status…",
  starting: "Starting…",
  ready: "TailRemote",
};
function renderDesktop() {
  const checking = m.desktop === "checking";
  const stopped = m.desktop === "stopped";
  const onDemand = stopped && m.googleMeet;
  const show =
    !m.closed &&
    (m.desktop === "ready" || (checking && desktop.hasAttribute("src")));
  $("#desktopPanel").hidden = m.closed;
  const state = $("#desktopState");
  const label = onDemand
    ? "On demand"
    : (desktopLabels[m.desktop] ?? m.desktop);
  const resume =
    desktop.dataset.checking && m.desktop === "ready" &&
    desktopSwitch === "disconnected";
  if (checking) desktop.dataset.checking = "true";
  else delete desktop.dataset.checking;
  if (state.textContent !== label) state.textContent = label;
  $("#desktopHint").textContent = onDemand
    ? m.connection.active
      ? "Screen sharing and Freefall tasks start the desktop automatically."
      : "You can start the desktop before joining Meet."
    : "Temporary desktop. Save your files before leaving the meeting.";
  $("#startDesktop").hidden = !stopped;
  $("#expandDesktop").hidden = !show;
  desktop.hidden = !show;
  if (show && (!desktop.hasAttribute("src") || resume))
    desktop.src = "/" + m.id + "/desktop";
  if (!show && desktop.hasAttribute("src")) {
    desktop.removeAttribute("src");
    freefallState("disconnected");
  }
}
function presence() {
  if (
    m &&
    !m.closed &&
    !document.hidden &&
    m.desktop &&
    m.desktop !== "stopped" &&
    (!desktop.hasAttribute("src") || desktopSwitch !== "disconnected")
  )
    post("presence").catch(() => {});
}
if (desktops) {
  setInterval(presence, 15000);
  document.addEventListener("visibilitychange", presence);
}
async function renderSession() {
  const c = m.connection;
  renderMeetTools();
  if (desktops) {
    renderDesktop();
    if (!m.googleMeet) {
      $("#live").hidden = true;
      $("#status").textContent = m.closed ? "Ended" : "Desktop meeting";
      return;
    }
  }
  $("#live").hidden = !c.enabled || m.closed || m.source !== "local";
  if (m.googleMeet) {
    $("#status").textContent = m.closed ? "Ended" : "Google Meet";
    $("#runtime").textContent =
      (c.errors?.meet === "Admission timed out" &&
        "Admission timed out after 5 minutes. Reconnect and ask the organizer to admit Folio in Meet.") ||
      Object.values(c.errors || {}).join(" · ") ||
      c.leaveReason ||
      (c.state === "Waiting for admission" &&
        "Waiting for the organizer to admit Folio in Google Meet.") ||
      c.state ||
      "Disconnected";
    $("#connect").hidden = c.active;
    $("#connect").textContent = c.state ? "Reconnect" : "Join Meet";
    return;
  }
  $("#status").textContent = m.closed
    ? "Ended"
    : c.active
      ? c.desktop && c.scribe
        ? "● Local call"
        : "Connecting"
      : "Local workspace";
  if ($("#live").hidden) {
    frame.removeAttribute("src");
    return;
  }
  const problems = Object.values(c.errors || {});
  $("#runtime").textContent = !c.active
    ? "Start a local call with a transcriber and Linux desktop."
    : problems.length
      ? problems.join(" · ")
      : "Scribe " +
        (c.scribe ? "ready" : "starting") +
        "  /  Desktop " +
        (c.desktop ? "ready" : "starting");
  $("#connectRow").hidden =
    c.active && c.scribe && c.desktop && !problems.length;
  $("#connect").textContent = c.active ? "Reconnect" : "Start call";
  $("#connect").hidden =
    c.active && !problems.length && !(c.scribe && c.desktop);
  if (!c.active && frame.hasAttribute("src")) {
    frame.removeAttribute("src");
    frame.hidden = true;
  }
  if (c.active && !frame.getAttribute("src")) {
    const { key } = await post("caller");
    frame.src = "/call#" + key;
    frame.hidden = false;
  }
}
const nearBottom = (log) =>
  log.scrollHeight - log.scrollTop - log.clientHeight < 50;
const chatTime = new Intl.DateTimeFormat(undefined, { timeStyle: "medium" });
$("#jumpChat").onclick = () => {
  $("#chatPanel").scrollIntoView();
  $("#chat").focus({ preventScroll: true });
};
function renderChat() {
  const panel = $("#chatPanel");
  panel.hidden = !admin || !m.googleMeet || !m.chat;
  $("#jumpChat").hidden = panel.hidden;
  if (panel.hidden) return;
  const chat = $("#chat");
  const count = m.chat.length;
  if (!count) {
    const empty = m.closed
      ? "No chat messages were saved."
      : "Messages will appear here while Folio is in Meet.";
    if (chat.textContent !== empty) chat.textContent = empty;
    return;
  }
  if (count === chat.childElementCount) return;
  const follow = nearBottom(chat);
  $("#chatCount").textContent = count === 1 ? "1 message" : count + " messages";
  if (!chat.childElementCount) chat.replaceChildren();
  const start = Date.parse(m.created);
  // History is immutable, but a late message can precede one already on screen.
  for (const [i, message] of m.chat.entries()) {
    const existing = chat.children[i];
    const code = message.code ?? "";
    if (
      existing?.dataset.event === message.event &&
      existing.dataset.code === code
    )
      continue;
    const row = el("div", "");
    row.dataset.event = message.event;
    row.dataset.code = code;
    const heading = el("div", "");
    heading.className = "row";
    heading.append(el("bdi", message.speaker));
    if (message.bot) {
      row.dataset.bot = "";
      heading.append(el("small", "Bot"));
    }
    const sent = new Date(start + Number(message.ms));
    const stamp = el("time", chatTime.format(sent));
    stamp.dateTime = sent.toISOString();
    heading.append(stamp);
    const body = el("p", message.body);
    body.dir = "auto";
    row.append(heading, body);
    chat.insertBefore(row, existing ?? null);
  }
  if (follow) chat.scrollTop = chat.scrollHeight;
}
function render() {
  $("h1").textContent = m.title;
  $("#meta").textContent = new Date(m.created).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  if (admin && m.meetLink)
    $("#meta").textContent += " · " + new URL(m.meetLink).pathname.slice(1);
  $("#count").textContent =
    m.segments.length === 1 ? "1 entry" : m.segments.length + " entries";
  renderChat();
  for (const s of ["#input", "#end", "#edit", "#add"]) $(s).hidden = m.closed;
  const { notes, canvas } = m.docs;
  if (nameKey !== notes.revision) {
    nameKey = notes.revision;
    $("#notes").replaceChildren();
    if (notes.content)
      for (const line of notes.content.split("\n"))
        $("#notes").append(el("p", line));
    else $("#notes").textContent = "No notes yet.";
  }
  if (!drag && docKey !== canvas.revision) {
    docKey = canvas.revision;
    draw(structuredClone(canvas));
  }
  if (feedKey !== m.segments.length) {
    feedKey = m.segments.length;
    const feed = $("#feed");
    const bottom = nearBottom(feed);
    feed.replaceChildren();
    if (!feedKey)
      feed.append(
        m.googleMeet
          ? "Meet speech will appear here after admission."
          : "Start your microphone in the call or transcribe a recording.",
      );
    for (const s of m.segments) {
      const d = el("div", "");
      d.dataset.id = s.speaker
        .split(" ")
        .map((x) => x[0])
        .join("")
        .slice(0, 2);
      d.append(
        el("b", s.speaker),
        el("small", time(s.ms) + " " + (s.lang || "").toUpperCase()),
        el("p", s.body),
      );
      // Both mixed audio and named Meet captions can populate the editor.
      const phrase = s.body.trim();
      if (m.googleMeet && phrase && phrase.length <= command.maxLength) {
        const review = el("button", "Review in Freefall");
        review.className = "review";
        review.onclick = () => {
          if (command.disabled) return;
          command.value = phrase;
          result.textContent = "From Meet. Review the task before running it.";
          command.focus();
        };
        d.append(review);
      }
      feed.append(d);
    }
    if (bottom) feed.scrollTop = feed.scrollHeight;
  }
}
const meetingPanels = document.querySelectorAll(
  "header div, article section, .rail",
);
function refresh() {
  return (refreshing ??= refreshWorkspace());
}
async function refreshWorkspace() {
  try {
    const list = await read("meetings");
    const id = location.hash.slice(1) || list[0]?.id;
    if (!id) {
      setStale(false);
      if ($(".rail").hidden) return;
      $("h1").textContent = "Your first meeting";
      $("#status").textContent = "Local workspace";
      $("#meta").textContent = "Create a workspace to get started.";
      for (const n of meetingPanels) n.hidden = true;
      $("#mobile").replaceChildren(
        new Option("Meetings", ""),
        new Option("+ New meeting", "new"),
      );
      $("#mobile").options[0].disabled = true;
      if (!$("dialog").open) $("#new").click();
      return;
    }
    if (!location.hash) history.replaceState(null, "", "#" + id);
    if (listKey !== JSON.stringify(list)) {
      listKey = JSON.stringify(list);
      const latest = list[0];
      const notice = $("#meetingNotice");
      if (!latest || latest.closed || latest.id === id)
        notice.replaceChildren();
      else if (admin && newestMeeting && newestMeeting !== latest.id) {
        const link = el("a", "Open " + latest.title + " ↗");
        link.href = "#" + latest.id;
        link.target = "_blank";
        link.rel = "noopener";
        notice.replaceChildren("New meeting · ", link);
      }
      newestMeeting = latest?.id;
      $("nav").replaceChildren();
      $("#mobile").replaceChildren(new Option("+ New meeting", "new"));
      for (const item of list) {
        const b = el("button", item.title);
        if (id === item.id) b.className = "active";
        b.onclick = () => (location.hash = item.id);
        $("nav").append(b);
        $("#mobile").append(new Option(item.title, item.id));
      }
      $("#mobile").value = id;
    }
    const next = await read(id);
    if (
      m &&
      (m.meetLink !== next.meetLink ||
        m.connection.listener !== next.connection.listener)
    ) {
      // Keep the desktop iframe, but invalidate controls tied to the old call.
      voice.show(null);
      pendingTool = null;
      feedKey = "";
    }
    m = next;
    if ($(".rail").hidden) {
      // The first invitation can arrive while the new meeting form is open.
      for (const n of meetingPanels) n.hidden = false;
      if (
        !directMeet &&
        !form.elements.title.value &&
        !form.elements.link.value
      )
        $("#createDialog").close();
    }
    render();
    await renderSession();
    setStale(false);
  } finally {
    refreshing = null;
  }
}
await refresh();
if (localCalls && directMeet) {
  history.replaceState(null, "", location.pathname + location.hash);
  if (!$("#createDialog").open) $("#new").click();
  if (!$("#meetLink").hidden) form.elements.link.focus();
}
if (m || admin) setInterval(refresh, 1200);
