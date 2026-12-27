// One selected meeting. Both views share the same pod, viewer and speech service.
window.DATA = window.DATA || {};
window.DATA.deskdive = {
  // key, x, y, width, height, icon, heading, caption, color, focus
  nodes: [
    ["web", 24, 28, 246, 92, "web", "Folio web app", "Title + optional Meet link", "ink", "join"],
    ["pool", 914, 28, 314, 92, "box", "Desktop pool", "One private pod per meeting", "ink", "join"],
    ["speech", 914, 186, 314, 124, "wave", "faster-whisper", "HTTP · port 4783 · audio in, text out", "blue", "speech"],
    ["operator", 24, 524, 246, 92, "person", "Admin viewer", "WebCodecs → canvas", "green", "desktop"],
    ["gateway", 412, 524, 345, 92, "key", "Folio proxy", "Admin session · per-pod bearer key", "green", "desktop"],
  ],
  // key, color, path, caption, label center x/y, two-way
  edges: [
    ["create", "ink", "M270 74 H412", "POST /meetings", 341, 59],
    ["desired", "ink", "M757 74 H914", "Start desktop", 835, 59],
    ["pod", "ink", "M1228 74 H1250 Q1262 74 1262 86 V376 Q1262 388 1250 388 H1228", "", 0, 0],
    ["audio", "blue", "M270 258 H412", "WebRTC mix", 341, 244],
    ["decode", "blue", "M757 250 H914", "WAV / text", 835, 235, true],
    ["operate", "green", "M270 571 H412", "WSS /{id}/stream", 341, 557, true],
  ],
  pod: {
    label: "1 POD  /  NO EGRESS",
    title: "Headless Sway",
    subtitle: "Wayland · 1280 × 720 · scale 1.5",
    encoder: "TailRemote 2.5.1",
    caption: "H.264 video out · admin input in",
    gateway: "Pod gateway · 8080",
    agent: "desktopd → DeskDive",
    local: "Local gRPC → MCP · observe only",
    baseline: "Mousepad · temporary file",
  },
  current: {
    title: "How Folio runs a meeting",
    intro: "One headless browser listens to Meet. A separate Sway desktop streams to the signed-in admin.",
    description: "Folio stores the meeting in Postgres. Its Meet session feeds Whisper. A private Sway pod streams H.264 to the admin through Folio, with keyboard and pointer input returning on the same socket.",
    proof: "<strong>Current boundary</strong> · The admin sees and controls the desktop. Participants in Google Meet receive no desktop stream.",
    footer: "Kubernetes desktop target · Counts assume linked meetings. A title alone creates a desktop with no Meet session.",
    labels: { listen: "FOLIO SERVER  /  BUN", speech: "SPEECH DEPLOYMENT", worker: "WORKSPACE DEPLOYMENT" },
    nodes: [
      ["pg", 412, 28, 345, 92, "db", "Folio API + PostgreSQL", "Meeting, link, notes and canvas", "ink", "join"],
      ["listen", 412, 186, 345, 124, "wave", "Meet session", "agent-browser · one Chrome per call", "blue", "speech"],
      ["worker", 412, 360, 345, 124, "db", "Workspace worker", "Apply commands to notes and canvas", "ink", "workspace"],
    ],
    participants: ["Google Meet", "Listener", "One linked room", "Mixed remote audio", "No presenter", "Admin sees the desktop"],
    edges: [
      ["save", "blue", "M584 120 V186", "Join / save text", 647, 157, true],
      ["docs", "ink", "M453 120 V139 Q453 149 443 149 H299 Q289 149 289 159 V326 Q289 336 299 336 H446 Q456 336 456 346 V360", "Read / edit", 363, 325, true],
      ["display", "green", "M914 571 H757", "WS /stream", 835, 557, true],
    ],
    mobile: [
      ["meet", "blue", "Google Meet · one listener", "Folio runs one headless Chrome session for each linked meeting. A desktop-only workspace skips this step."],
      ["listen", "blue", "Meet session", "The Bun server captures incoming WebRTC audio from the isolated browser."],
      ["worker", "ink", "Workspace worker", "Read transcript segments from Postgres and apply matching commands to the saved notes and canvas."],
    ],
    flows: {
      overview: {
        name: "Overview", color: "ink",
        path: ["Create a workspace", "Start the desktop and any linked call", "Stream to the admin"],
        title: "The call and the desktop run independently",
        summary: "The server starts the desktop and the Meet session in parallel. The meeting ID connects both to the same workspace. Google credentials and live audio stay outside the desktop pod.",
        facts: [
          ["One browser per linked call", "The Bun server tracks active calls in memory. Each named agent-browser session runs its own headless Chrome. The current chart runs one server replica."],
          ["One desktop per workspace", "The pod runs Sway and Mousepad. TailRemote captures the display for up to two viewers, each with its own encoder process."],
          ["One persistent workspace", "PostgreSQL stores transcript segments and the latest notes and canvas with revision numbers. The file open in Mousepad belongs to this temporary desktop."],
        ],
      },
      join: {
        name: "Create", color: "ink", nodes: "web pg pool desk listen meet", edges: "create desired pod save audio",
        path: ["POST /meetings", "Save meeting and documents", "Start the pod and any linked call"],
        title: "A title is enough to start the desktop",
        summary: "With desktops enabled, the server creates the meeting, optional Meet code and initial documents in one transaction. A valid Google Meet link also starts the call monitor.",
        facts: [
          ["Application", "The server calls <code>desktops.start()</code> and starts <code>connect()</code> for a link. A title-only workspace has zero Meet sessions."],
          ["Cluster", "The pool reconciles the requested desktops with Kubernetes. Each meeting gets a plain pod named <code>folio-{id}</code> in the desktop namespace."],
          ["Readiness", "The gateway waits for a real keyframe before it listens on port 8080. The server routes a viewer only to a ready pod."],
        ],
      },
      workspace: {
        name: "Workspace", color: "ink", nodes: "pg worker web listen", edges: "docs save create",
        path: ["Saved segment", "Claim event once", "Apply matching actions", "Revise notes or canvas"],
        title: "The saved canvas lives in PostgreSQL",
        summary: "The meeting page, the video canvas and the temporary file in Mousepad serve different purposes. Desktop pixels do not update Folio documents.",
        facts: [
          ["Workspace worker", "The worker claims unprocessed segments in a transaction and runs the command rules from <code>tools.js</code>."],
          ["Document writes", "A matching command updates the document and its revision. The web app also saves edits through Folio with a revision check."],
          ["Desktop viewer", "WebCodecs draws the live desktop into an HTML canvas. Closing the desktop discards its local files while the meeting documents remain."],
        ],
      },
      cleanup: {
        name: "Cleanup", color: "ink", nodes: "pg pool desk gateway operator listen meet", edges: "desired pod save operate display",
        path: ["Close or detect idle", "Close viewers", "Delete by pod UID", "Keep documents"],
        title: "Desktop lifetime follows meeting activity",
        summary: "The in-memory pool reconciles roughly every five seconds. An explicit close releases the desktop and disconnects the call. Kubernetes caps the pod lifetime at 12 hours.",
        facts: [
          ["Linked meeting", "A confirmed lone bot starts a 90-second timer. A clean disconnect can release the pod immediately. Waiting for admission does not count as confirmed solitude."],
          ["Desktop only", "The admin page signals presence. After 90 seconds without a refresh the pool expires the desktop."],
          ["Server restart", "Desired desktops and keys live in memory. The pool removes orphaned pods on reconciliation. Saved documents survive."],
        ],
      },
    },
  },
  proposed: {
    title: "Two bots, one Sway desktop",
    intro: "Reuse TailRemote for presentation. Run DeskDive beside Sway for on-demand snapshots.",
    description: "Two independent Rust deployments join a linked meeting. The listener transcribes. The presenter shares a read-only Folio tab. Folio routes observation requests through the private pod gateway to desktopd and DeskDive. Dashed elements are proposed.",
    proof: "<strong>Validation needed</strong> · Prove native Meet tab sharing in headless Chrome. DeskDive v0.4.2 on Sway can observe only. The admin retains keyboard and pointer control.",
    footer: "Proposed for linked meetings · Two independent roles per call. Eight pods is a quota. Throughput needs a load test.",
    labels: { listen: "NEW  /  MULTI-TENANT RUST SERVICE", speech: "SPEECH DEPLOYMENT", present: "NEW  /  MULTI-TENANT RUST SERVICE" },
    additions: "listen present presenter save lease request observe screen share",
    nodes: [
      ["pg", 412, 28, 345, 92, "db", "Folio API + PostgreSQL", "Meeting + two proposed role leases", "ink", "join"],
      ["listen", 412, 186, 345, 124, "wave", "botd listen", "Chrome A · one session per meeting", "blue", "speech"],
      ["present", 412, 360, 345, 124, "monitor", "botd present", "Chrome B · Meet + a read-only tab", "rust", "share"],
    ],
    participants: ["Google Meet", "Listener", "Same meeting link", "Independent admission", "Presenter", "Shares the viewer tab"],
    edges: [
      ["save", "blue", "M584 120 V186", "Lease / transcript", 654, 157, true],
      ["lease", "ink", "M453 120 V139 Q453 149 443 149 H299 Q289 149 289 159 V326 Q289 336 299 336 H446 Q456 336 456 346 V360", "Lease / edits", 373, 325, true],
      ["presenter", "ink", "M412 405 H270", "Join room", 341, 391],
      ["share", "green", "M412 456 H270", "Present tab", 341, 442],
      ["screen", "green", "M475 524 V484", "View only", 519, 509],
      ["request", "rust", "M697 484 V524", "Observe", 650, 509, true],
      ["observe", "rust", "M757 546 H914", "POST /observe", 835, 532, true],
      ["display", "green", "M914 595 H757", "WS /stream", 835, 581, true],
    ],
    mobile: [
      ["meet", "blue", "Google Meet · two roles", "Each worker takes a separate lease and joins the same link using its own account. Each proceeds independently."],
      ["listen", "blue", "Proposed · botd listen", "A Rust deployment holds isolated Chrome sessions and transcribes each admitted call."],
      ["present", "rust", "Proposed · botd present", "A second Rust deployment runs a read-only viewer and asks Meet to present that tab. Observation requests go through Folio."],
      ["observer", "rust", "Proposed · desktopd", "The pod gateway would call a Rust process over a Unix socket. DeskDive MCP supplies snapshots only on native Sway."],
    ],
    flows: {
      overview: {
        name: "Overview", color: "ink",
        path: ["Two bots join independently", "Present the viewer tab", "Request snapshots as needed"],
        title: "Prove the screen share before adding the agent",
        summary: "The existing stream already delivers the screen. The presenter needs a read-only tab and a successful native Meet share. DeskDive adds a separate observation tool and can be evaluated independently.",
        facts: [
          ["Reuse the screen path", "Keep the Sway pod, TailRemote capture, Folio proxy and WebCodecs viewer. Reserve one viewer for the admin and one for the presenter."],
          ["Keep roles independent", "Run one Rust binary in two deployments. Each holds many isolated sessions. Neither worker calls the other. A failed presentation must leave the transcript running."],
          ["Keep the pod private", "Folio remains the only caller on port 8080. A new observation route reaches desktopd locally. The browser never dials the pod."],
        ],
      },
      join: {
        name: "Create", color: "ink", nodes: "web pg pool desk meet listen present", edges: "create desired pod lease save audio presenter",
        path: ["Save workspace", "Create two leases", "Workers join independently", "Report per-role state"],
        title: "One button starts two independent roles",
        summary: "Extend the existing meeting transaction with two desired roles for a linked call. Each Rust deployment claims only its own role. Each can wait for admission or reconnect independently.",
        facts: [
          ["Data model", "Add tenant ownership and one active lease per tenant, meeting and role. Bind each lease to a worker, generation and expiry. Use the existing meeting ID for both."],
          ["Concurrency", "Give each call a bounded task, separate browser state and its own audio queues. Count Chrome sessions and speech backlog before setting placement limits."],
          ["Isolation test", "Run two tenants concurrently. Restart one presenter. Check that neither listener drops audio, transcripts stay separate and the expired presenter cannot reconnect."],
        ],
      },
      workspace: {
        name: "Workspace", color: "ink", nodes: "web pg present", edges: "create lease",
        path: ["Presenter tool", "Folio checks scope", "Save revision", "Refresh meeting page"],
        title: "Edit the saved document through Folio",
        summary: "For a request like “add a follow-up card”, give the presenter a meeting-scoped document tool. Reuse the existing validation and revision checks. This path works independently of desktop automation.",
        facts: [
          ["Read the latest revision", "Load the notes or canvas for the assigned meeting. Keep the presenter’s document grant separate from its read-only viewer grant."],
          ["Make one edit", "Apply a typed operation through Folio. Reuse the notes and canvas handlers in <code>server.js</code> and <code>saveDocument()</code> in <code>db.js</code>."],
          ["Handle conflicts", "On HTTP 409, reload and reconcile the intended edit. Check the card survives reopening. Presenting the saved canvas itself requires rendering the document in the shared view."],
        ],
      },
      share: {
        name: "Share tab", color: "green", nodes: "desk gateway operator present meet", edges: "display operate screen share",
        path: ["TailRemote", "Folio proxy", "Read-only WebCodecs tab", "Native Meet presentation"],
        title: "Give the presenter the second viewer slot",
        summary: "Issue a scoped grant to a dedicated viewer tab. The existing admin viewer accepts input, so enforce a new read-only role at the proxy and the pod gateway before admitting the presenter.",
        facts: [
          ["Decode in the actual image", "Check <code>VideoDecoder.isConfigSupported</code> for the H.264 profile. Wait for decoded frames, then confirm changing pixels in the headless presenter container."],
          ["Test a real presentation", "Use a controlled Meet room. A separate participant must see the viewer tab change when the admin types. Report blocked permission, host policy or unsupported capture explicitly."],
          ["Protect the operator", "One encoder runs per viewer. Measure CPU with both active, reject a third, and verify that sending a key from the presenter is rejected even if its page is modified."],
        ],
      },
      control: {
        name: "DeskDive", color: "rust", nodes: "desk gateway present observer", edges: "request observe",
        path: ["Presenter", "Folio", "Pod gateway", "Local gRPC", "desktopd", "DeskDive MCP"],
        title: "Test what DeskDive can see on Sway",
        summary: "The production image does not include DeskDive. Test its pinned lab version in a separate Sway build with grim. Compare its output with a still from the viewer before adding a second capture path.",
        facts: [
          ["Authenticated route", "Folio checks the caller’s tenant, meeting, role, lease generation, pod UID, scope and expiry. It resolves the pod itself and sends the pod key on the private request."],
          ["Inside the pod", "Add a separate HTTP observation handler to the existing gateway. Call Rust desktopd via gRPC on a private Unix socket. desktopd invokes desktop_observe over MCP stdio."],
          ["Where control stops", "Verify the captured image against the viewer at 1.5× scale. Native Sway input and trusted confirmation are unavailable in this version. Leave autonomous clicks and voice commands disabled."],
        ],
      },
      cleanup: {
        name: "Cleanup", color: "ink", nodes: "meet pg pool present listen desk gateway", edges: "save lease presenter audio desired pod display",
        path: ["Last human leaves", "Wait 90 seconds", "Revoke grants", "Drain roles", "Remove pod"],
        title: "Two bots can keep an empty room alive",
        summary: "The current participant-count check assumes one bot. Have Folio ignore known bot identities when computing human presence, while each worker continues reporting its own call state.",
        facts: [
          ["Presence", "Test two bots alone, a returning human and unknown roster state. Unknown presence must not count as confirmed absence. Retain the 12-hour desktop limit."],
          ["Independent failures", "A failed DeskDive snapshot must leave the viewer up. If the presenter loses its lease, stop its stream. Avoid interrupting the listener."],
          ["Shutdown", "Stop presenting, flush final transcript segments once, revoke viewer access and remove the correct pod by UID. Retain the workspace and discard transient media."],
        ],
      },
    },
  },
  common: {
    speech: {
      name: "Transcript", color: "blue", nodes: "meet listen speech pg", edges: "audio decode save",
      path: ["Remote tracks", "16 kHz mono PCM", "≈5 s WAV", "Whisper", "Postgres segments"],
      title: "Audio stays on the meeting side",
      summary: "The live Meet path mixes incoming WebRTC audio, batches PCM into WAV and calls the speech service directly. The proposed listener reuses this path. The desktop socket carries zero audio.",
      facts: [
        ["Capture", "The page taps remote tracks. One mix means one Google Meet label. Speaker identity cannot be inferred from that label."],
        ["Transcribe", "The HTTP speech service returns timed text. The separate transcriber handles upload and local stream paths. Measure queue delay before scaling concurrent calls."],
        ["Persist", "Folio appends transcript events in PostgreSQL. Workspace rules read the text. Raw audio passes through memory during recognition."],
      ],
    },
    desktop: {
      name: "Desktop", color: "green", nodes: "operator gateway desk pool", edges: "operate display pod",
      path: ["Sway", "TailRemote H.264", "Pod gateway", "Folio proxy", "Admin WebCodecs"],
      title: "One authenticated socket carries video and input",
      summary: "The signed-in admin opens /{id}/desktop. Its viewer connects to Folio on /{id}/stream. The server checks the session and opens a private WebSocket to the ready pod with a per-pod bearer key.",
      facts: [
        ["Capture", "TailRemote captures the headless Sway display. The gateway removes the length prefix and sends a keyframe flag plus an Annex B H.264 unit per binary message."],
        ["Decode", "The viewer hands packets to WebCodecs VideoDecoder and draws into a 1280 × 720 canvas. The private pod address and key stay within the cluster."],
        ["Input", "Pointer, wheel, keyboard and text messages return over the same socket. The gateway passes them to TailRemote on stdin. The current route allows two viewers."],
      ],
    },
  },
  mobile: [
    ["web", "ink", "Create a meeting", "The web app sends the title and optional link to Folio."],
    ["pg", "ink", "Folio + PostgreSQL", "Persist the meeting, transcript, notes and canvas. Start a private desktop even for a title-only workspace."],
    ["speech", "blue", "faster-whisper", "The live call sends WAV over HTTP to port 4783. Folio saves the text in PostgreSQL."],
    ["pool", "ink", "Desktop pool", "Folio manages a single private pod for each active workspace. The chart permits eight desktop pods."],
    ["desk", "green", "Sway + TailRemote", "Headless Wayland at 1280 × 720. The gateway on port 8080 streams H.264 and returns admin input to TailRemote."],
    ["gateway", "green", "Folio proxy", "The server connects to the pod using its bearer key. The pod accepts traffic only from the server."],
    ["operator", "green", "Admin viewer", "The authenticated browser decodes H.264 with WebCodecs. The same WebSocket carries input back to Sway."],
  ],
  sections: [
    ["Implementation map", `<div class="compare">
      <section><h3>Call and workspace</h3>
        <p><code>server.js</code> and <code>db.js</code> create the meeting. <code>runtime.js</code> and <code>meet/session.js</code> own the linked call.</p>
        <p><code>meet/capture.js</code> captures incoming audio. <code>media.js</code>, <code>stream.js</code> and <code>speech.py</code> produce transcript segments. <code>worker.js</code> runs workspace rules.</p></section>
      <section><h3>Linux desktop</h3>
        <p><code>desktops.js</code> manages pods and proxies the viewer. <code>charts/meeting/templates/desktops.yaml</code> defines access and quota.</p>
        <p><code>desktop/sway.conf</code>, <code>desktop/stream.c</code> and <code>desktop/gateway.js</code> provide capture and input. <code>web/app.js</code> embeds <code>web/desktop.js</code>.</p></section></div>
        <p>The <code>lab</code> target in <code>desktop/Dockerfile</code> and <code>lab/desk.py</code> are a separate experiment. The Kubernetes <code>desktop</code> target uses native Wayland with XWayland disabled.</p>`],
    ["Proposed observation API", `<p>Use a private <code>POST /observe</code> inside the existing server-to-pod route. Reject stale or wrongly scoped requests before dialing the pod. The gateway validates its bearer key and calls the <a href="desktop.proto">proposed protobuf contract</a> over a Unix socket. A failed snapshot should leave the encoder untouched.</p>
      <p>Video stays on <code>/stream</code>. A future voice integration needs a separate audio path. Keep online inference outside this pod because its network policy denies outbound connections.</p>`],
    ["Why DeskDive remains read-only", `<p>The lab pins <a href="https://github.com/lymvista/DeskDive/blob/v0.4.2/docs/wayland.md">v0.4.2</a>. Its Sway backend needs <code>grim</code> for capture. Verify the backend with <code>deskdive doctor --json</code> in the running Sway session, then compare a still from <code>desktop_observe</code> with the live viewer.</p>
      <p>The <a href="https://github.com/lymvista/DeskDive/releases/tag/v0.5.2">v0.5.2 release</a> adds optional virtual input. The <a href="https://github.com/lymvista/DeskDive/blob/v0.5.2/src/desktop/wayland.rs#L1497-L1510">Wayland driver</a> checks two opt-ins, and <a href="https://github.com/lymvista/DeskDive/blob/v0.5.2/src/desktop/wayland/remote.rs#L128-L150">input verification</a> depends on <a href="https://github.com/lymvista/DeskDive/blob/v0.5.2/src/desktop/wayland/physical.rs#L508-L532">live physical input monitoring</a>. This pod has no physical input devices mounted. An upgrade alone does not prove supervised control.</p>`],
    ["How many calls fit?", `<p>The counter shows requested sessions for linked meetings. The desktop namespace has an eight-pod quota. At the limit, the proposal needs 16 separate Meet sessions and up to 16 active video encoders across eight pods. A title-only workspace takes one pod and no Meet sessions.</p>
      <p>The current Meet path uses the first configured account. The target needs isolated account assignments, bounded queues per tenant and measured limits for Chrome memory, speech backlog and video. The chart limits each desktop to one CPU and 768 MiB. Test both viewers together before setting the call limit.</p>`],
    ["Evidence and acceptance tests", `<p><b>Checked locally · 27 Dec 2026</b> — In headless Chrome for Testing, the current <code>web/desktop.js</code> viewer decoded red, green and blue from a synthetic 30-frame Annex B stream (1280 × 720, <code>avc1.42E01F</code>). A simulated WebSocket received the expected pointer and key messages. A single buffered keyframe did not paint on its own in this test.</p>
      <p>Keep the pod’s keyframe readiness probe. Before presenting, wait for the viewer to paint and verify visible changes in a controlled call. The local test covered the browser. Live Sway capture, the second viewer role and native Meet presentation still need integration tests.</p>
      <p>Check <a href="https://support.google.com/meet/answer/9308856?hl=en">Meet presentation controls</a> and <a href="https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia">browser capture requirements</a> in the actual presenter environment.</p>
      <ol><li>Extend <code>desktop/smoke.js</code> and <code>tests/kubernetes.sh</code> to cover admin input, presenter rejection, two simultaneous decoders and an expired grant.</li>
      <li>Verify changing pixels from a second Meet participant. A local preview alone cannot establish successful presentation.</li>
      <li>Compare a DeskDive observation with the same Sway output. Stop desktopd and verify the viewer continues.</li>
      <li>Run two simultaneous rooms, restart a presenter and verify isolation, transcript continuity and cleanup after the last human leaves.</li></ol>`],
  ],
};
