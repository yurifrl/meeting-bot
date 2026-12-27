// The map shows one selected meeting in the proposed Kubernetes deployment.
window.DATA = window.DATA || {};
window.DATA.deskdive = {
  nodes: [
    // key, x, y, width, height, icon, heading, caption, color, focus
    ["web", 24, 28, 246, 92, "web", "Folio web app", "Paste a link · Join", "ink", "join"],
    ["pg", 412, 28, 345, 92, "db", "Folio API + PostgreSQL", "One meeting · two role requests", "ink", "join"],
    ["pool", 914, 28, 314, 92, "box", "Desktop pool", "Folio creates a private pod", "ink", "join"],
    ["listen", 412, 186, 345, 124, "wave", "botd listen", "Chrome A · one profile per call", "blue", "speech"],
    ["speech", 914, 186, 314, 124, "wave", "Whisper", "Swap or scale the speech model", "blue", "speech"],
    ["present", 412, 360, 345, 124, "monitor", "botd present", "Chrome B · Meet + a viewer tab", "rust", "control"],
    ["operator", 24, 524, 246, 92, "person", "Operator", "Open the desktop link", "green", "share"],
    ["gateway", 412, 524, 345, 92, "key", "Folio web gateway", "Check access · route one session", "green", "share"],
  ],
  labels: {
    listen: "RUST  /  SHARED DEPLOYMENT",
    speech: "SPEECH DEPLOYMENT",
    present: "RUST  /  SHARED DEPLOYMENT",
  },
  // A two-way arrow carries requests and responses over a single connection.
  edges: [
    // key, color, path, caption, label center x/y, both ways
    ["create", "ink", "M270 74 H412", "Create meeting", 341, 59],
    ["desired", "ink", "M757 74 H914", "Desired state", 835, 59],
    ["pod", "ink", "M1228 74 H1250 Q1262 74 1262 86 V376 Q1262 388 1250 388 H1228", "", 0, 0],
    ["peers", "ink", "M453 120 V139 Q453 149 443 149 H299 Q289 149 289 159 V326 Q289 336 299 336 H446 Q456 336 456 346 V360", "Presenter lease", 372, 325],
    ["save", "blue", "M584 120 V186", "Lease / transcript", 655, 157, true],
    ["listen", "blue", "M270 258 H412", "Live audio", 341, 244],
    ["decode", "blue", "M757 250 H914", "WAV / text", 835, 235, true],
    ["input", "rust", "M270 405 H412", "Live audio", 341, 391],
    ["grpc", "rust", "M757 409 H914", "gRPC · mTLS", 835, 395, true],
    ["present", "green", "M412 456 H270", "Share tab", 341, 442],
    ["display", "green", "M914 571 H757", "Pod WebSocket", 835, 557, true],
    ["screen", "green", "M584 524 V484", "View only", 631, 508],
    ["operate", "green", "M270 571 H412", "viewer · WSS", 341, 557, true],
  ],
  mobile: [
    ["web","ink","Folio → PostgreSQL","Save one meeting, a listener request and a presenter request in one transaction."],
    ["listen","blue","Meet → botd listen ⇄ Whisper","Chrome A captures live audio. A Tokio task sends WAV batches to Whisper and saves text through Folio."],
    ["present","rust","Meet → botd present ⇄ desktopd","Chrome B joins independently. The presenter connects over mTLS gRPC with a meeting-scoped grant."],
    ["desk","rust","One Linux pod → DeskDive","desktopd runs DeskDive locally over MCP or feeds its voice session through PulseAudio. Both use this meeting’s X11 desktop."],
    ["gateway","green","Desktop stream → Folio gateway","The operator uses the viewer. A separate read-only viewer tab supplies pixels to the presenter."],
    ["operator","green","Chrome B → Meet presentation","Present only the viewer tab. Headless selection and host permission need a live test."],
  ],
  sections: [
    ["What runs today, and what would change?", `<div class="compare">
      <section><h3>Already in the admin deployment code</h3>
      <p>Join → Folio → one Meet listener → Whisper → PostgreSQL</p>
      <p>Join → desktop pool → one private pod → authenticated viewer</p>
      <p>These paths start independently. The operator can use the desktop. The Meet participants do not see it.</p></section>
      <section><h3>Proposed additions</h3>
      <p>Join → two role leases → two isolated Meet sessions</p>
      <p>Presenter → mTLS gRPC → desktopd → DeskDive on X11</p>
      <p>Read-only viewer → Chrome B → Present a tab in Meet. Verify this last hop before porting the listener to Rust.</p></section></div>
      <p>Baseline <code>2a565c4</code>. This describes the code with the admin desktop and Google account configured. The macOS lab already demonstrates DeskDive over MCP on its local desktop.</p>`],
    ["How does botd talk to desktopd?", `<p>The presenter gets the active pod address and a short-lived grant from Folio. It opens a private <b>tonic</b> channel to that exact pod. A service that load-balances requests across desktops could send a command to the wrong meeting.</p>
      <pre>service Desktop {
  rpc Control(stream Request) returns (stream Event);
  rpc FeedMicrophone(stream AudioFrame) returns (AudioReceipt);
}</pre>
      <p>Authenticate both workloads with mTLS. Folio signs a grant for the tenant, meeting, role owner, lease generation, pod UID, allowed operations and expiry. Verify the presenter certificate against the grant and the pod certificate against the assignment. Stop the streams when the lease ends. No shell or approve method is exposed.</p>
      <p><b>Tool mode</b> · Observe returns a still image and an observation ID. A click must reference it. Deduplicate request IDs. Return a review state when DeskDive asks for confirmation. <b>Voice mode</b> · Forward the meeting mix into PulseAudio instead. Do not run two independent writers on one display.</p>
      <p>The <a href="desktop.proto">proposed protobuf contract</a> covers control and audio input. Video uses the authenticated viewer. Keep board revisions on the workspace API.</p>`],
    ["What limits parallel calls?", `<p>Each meeting reserves two role slots, two browser processes with different profiles and credentials, and one desktop pod. Keep the Rust tasks lightweight. Limit new calls by available account leases, Chrome memory, desktop quota and the speech queue. A Tokio task is not a tenant isolation boundary.</p>
      <p>The admin chart caps the desktop namespace at <b>eight pods</b>. The counter illustrates requested resources up to that quota. It is not a measured capacity. The current Meet monitor uses only account 1. A pool of dedicated identities must be tested before promising concurrent calls.</p>
      <p>Prevent a noisy tenant from starving others with per-tenant limits and separate queues. Keep the controller single-writer until desired state and leases are durable. On shutdown, drain active calls before retiring a replica.</p>
      <p><b>Two bots left alone</b> · The current check treats a participant count above one as another attendee. Have the workspace count non-bot attendees from roster evidence, excluding its leased identities and presentation tiles. Unknown is distinct from empty. Keep the 90-second empty-room grace and the 12-hour maximum pod lifetime.</p>`],
    ["How would we prove this works?", `<ol>
      <li><b>Start with the existing desktop.</b> Use a second headless Meet bot with its own profile. Give it a view-only viewer tab showing a changing board. A separate observer must see the update in a native Meet presentation, with no Meet mirror or camera tile substitution.</li>
      <li><b>Prove one action.</b> Run desktopd in that pod. Use Observe → Click to add a board step through DeskDive. Verify the revision in the web app and after reopening. Check wrong-meeting and expired grants fail. A review request must be visible and stop automation.</li>
      <li><b>Prove voice independently.</b> Feed a known Portuguese or English phrase from the presenter’s received audio to the configured DeskDive session. Verify the virtual mic and an intended action. The listener must save one transcript. Keep outgoing speech muted until an explicit cue and a separate return path are tested.</li>
      <li><b>Run two meetings.</b> Use unique spoken phrases and board labels. Compare both transcripts and screens. Stop one desktop while both calls run. Verify its listener continues, the other meeting is unchanged, and both pods disappear after their meetings end.</li>
    </ol>`],
    ["What changes in this repository?", `<ol>
      <li><b>Keep the browser adapter.</b> <code>server.js</code> can already start the admin desktop and Meet listener in parallel. <code>runtime.js</code> holds the single Meet session locally. Move browser ownership into each botd pool. Reuse <code>meet/login.js</code> and <code>meet/capture.js</code> through a small child process first.</li>
      <li><b>Keep the app and database.</b> Extend <code>schema.sql</code> with tenant-scoped role leases and desktop assignments. Derive tenant identity from the authenticated request. Enforce scope on every app read, write and stream. Use the revision checks from <code>board.js</code> for the native canvas. Have Folio open a separate revision stream to desktopd for board sync. This needs a dedicated RPC beyond the control sketch.</li>
      <li><b>Package the right desktop.</b> In the inspected image split, <code>desktop/Dockerfile</code> installs DeskDive only in the lab target. The standalone branch of <code>desktop/boot.sh</code> skips PulseAudio. Include both in the pod image, plus desktopd and the board. Run them under the same display user.</li>
      <li><b>Replace the Mac bridge.</b> <code>lab/desk.py</code> starts <code>deskdive mcp</code> using container exec. desktopd launches that child directly, initializes MCP and sends typed tool calls. It needs neither a container socket nor Kubernetes exec privileges.</li>
      <li><b>Extend the chart.</b> Keep the dedicated desktop namespace. Add the two botd deployments and a rule allowing presenter control and Folio board sync to reach desktopd over gRPC. Keep the desktop port limited to the web gateway. Route any in-cluster voice model calls explicitly because desktop egress is currently denied.</li>
    </ol>`],
    ["Technical references", `<p><a href="https://github.com/lymvista/DeskDive/blob/v0.4.2/docs/cli-and-tui.md">DeskDive v0.4.2 CLI and MCP</a> · <a href="https://github.com/lymvista/DeskDive/blob/v0.4.2/docs/configuration.md">Voice configuration</a> · <a href="https://github.com/hyperium/tonic">Rust tonic</a> · <a href="https://grpc.io/docs/guides/auth/">gRPC authentication</a> · <a href="https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia">Screen capture permissions</a> · <a href="https://support.google.com/meet/answer/9308856?hl=en">Google Meet presentation controls</a></p>`],
  ],
  flows: {
    overview: {
      name: "Overview", color: "ink",
      title: "Two Rust binaries, three workloads",
      summary: "Deploy botd once for listening and once for presenting. Each replica runs multiple calls in parallel. Add desktopd to the private Linux pod that Folio already creates for each meeting.",
      path: ["Folio saves the meeting", "Two bots join independently", "One desktop serves this meeting"],
      facts: [
        ["Shared across meetings", "Folio, PostgreSQL, both botd pools and Whisper. Each pool leases work for its own role. The two bots never call each other."],
        ["Private to a meeting", "Two separate Meet identities and Chrome profiles, one desktop pod, one canvas. The desktop has no Google account or database credentials."],
        ["First thing to prove", "Use a second Meet client to verify an actual shared tab. Seeing the desktop in Folio only verifies the viewer."],
      ],
    },
    join: {
      name: "Join", color: "ink",
      title: "One click starts two independent joins",
      summary: "The API commits the meeting, documents and desired roles together. Folio reconciles a desktop pod while the listener and presenter claim work independently. Admission is separate for each bot.",
      nodes: "web pg pool listen present meet desk", edges: "create desired pod save peers",
      path: ["POST /meetings", "Commit two roles", "Claim each lease", "Join twice and start the pod"],
      facts: [
        ["One owner per role", "Use a unique (tenant, meeting, role) key. Claim with a short transaction, then heartbeat a time-limited lease. A new owner increments the generation. Never hold the lock for the call."],
        ["One browser per join", "Reserve a different bot account per active role and launch a separate headless Chromium process with a private profile. Queue if no slot is free. The web user never signs in to Google for a bot."],
        ["One current desktop", "Keep desktops.js as the controller. Persist desired state before scaling Folio. Select one Ready pod by meeting and UID, then provide its private endpoint and a short-lived grant to the presenter."],
      ],
    },
    speech: {
      name: "Transcript", color: "blue",
      title: "Rust schedules calls. Whisper decodes speech.",
      summary: "Keep the existing Meet capture adapter. Chromium receives the incoming WebRTC tracks. A separate Rust Tokio task for each listener buffers audio, calls the speech service and appends final text through Folio.",
      nodes: "meet listen speech pg web", edges: "listen save decode create",
      path: ["Meet audio", "16 kHz mono PCM", "5 s WAV batches", "Whisper", "Final text in Postgres"],
      facts: [
        ["Use what works", "Reuse meet/capture.js and its agent-browser session. The incoming mix yields one Google Meet label. Naming speakers would require another source of speaker identity."],
        ["Keep calls independent", "Use a bounded queue per call and a global cap on in-flight inference. On overflow report a gap, never let a slow meeting stall the others. The current Python HTTPServer handles requests serially per replica."],
        ["Finish cleanly", "Drain the final partial batch before marking the meeting closed. Deduplicate by tenant, meeting, capture generation, batch and segment. Keep raw audio in memory only."],
      ],
    },
    control: {
      name: "DeskDive", color: "rust",
      title: "The presenter calls a private Rust API",
      summary: "botd present connects directly to the assigned desktopd endpoint. The controller supplies its address and certified identity. Mutual TLS checks both workloads. A short-lived grant limits each stream to this meeting and pod.",
      nodes: "meet present pool desk", edges: "pod input grpc",
      path: ["Presenter", "gRPC + scoped grant", "desktopd", "DeskDive", "X11 desktop"],
      facts: [
        ["Use one driver at a time", "For voice, stream this presenter’s own incoming PCM to the meeting sink. Configure DeskDive’s voice session to hear meeting.monitor with a speech backend and a brain. Validate microphone capture and turn handling."],
        ["Use MCP for explicit tools", "In tool mode, desktopd spawns deskdive mcp in the display session. Translate typed Observe / Click requests into desktop_observe / desktop_act over stdio. MCP has no raw audio tool."],
        ["Check every request", "Bind tenant, meeting, generation, pod UID, caller, scopes and expiry. Reject stale requests. Use one writer, honor review-required results and stop on takeover. Never assume a remote click can approve a local confirmation."],
      ],
    },
    share: {
      name: "Screen share", color: "green",
      title: "The presenter shares a dedicated viewer tab",
      summary: "Reuse the authenticated viewer for the browser desktop. Give the presenter a server-enforced read-only view. Chrome B must then publish just that tab through Meet’s presentation feature. This last step needs a live test.",
      nodes: "meet present desk gateway operator", edges: "display screen operate present",
      path: ["Xvfb display", "Desktop stream", "Folio gateway", "Read-only viewer tab", "Meet presentation"],
      facts: [
        ["Operator access", "An authenticated desktop link opens the viewer through the web gateway. Check the user and meeting on upgrade. Use a separate input-enabled route only for explicit takeover. Pause automation first."],
        ["Presentation access", "Use a different server-side read-only stream. Keep the display server on loopback and protect its WebSocket proxy. Share only the dedicated viewer tab so the call cannot mirror itself."],
        ["Unproven in headless Meet", "The host can restrict sharing and Chrome can require fresh consent. Verify a moving canvas as a presentation from a second client. Report blocked sharing separately and keep the desktop link available."],
      ],
    },
    recover: {
      name: "End & recovery", color: "ink",
      title: "A desktop failure leaves transcription running",
      summary: "The workspace tracks the listener, presenter, desktop and screen share separately. Losing a pod should invalidate its access immediately. A recovered desktop loads the latest saved board revision.",
      nodes: "web pg pool desk present listen gateway", edges: "save create desired pod peers grpc display",
      path: ["Stop new actions", "Leave both calls", "Drain text and board changes", "Close and revoke", "Remove the pod"],
      facts: [
        ["Lost desktop", "Freeze actions and stop the share. Reconcile a replacement pod with a new grant, restore the saved canvas and recheck the share. Other application state is ephemeral. Never replay an uncertain click."],
        ["Lost bot replica", "The old owner stops when its lease expires. A new owner fences stale updates with a higher generation and opens a fresh browser. Report the audio gap and any new admission request."],
        ["End meeting", "Give final writes a bounded drain period and flag incomplete work. Keep notes, transcript and canvas. Revoke grants, close streams and remove the pod by UID. The two bots must be excluded from the idle calculation. Keep an absolute deadline."],
      ],
    },
  },
};
