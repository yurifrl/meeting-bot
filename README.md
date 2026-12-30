# Folio

## Personal Kubernetes deployment

Open [Folio administration](https://folio.syscd.space/) on the personal tailnet and sign in with the Folio admin password. Create a meeting with just a title to open a Linux desktop. Add a Google Meet link to also request transcription. The bot signs in automatically using its configured account. The Listener runs headlessly and can present this meeting’s desktop on request.

The Listener keeps transcribing while the **meeting AI** handles requests. When a request needs a screen, Folio starts that meeting’s private desktop and hands control to **Freefall** once the screen, input and vision model are ready. The meeting AI resumes if the desktop disappears. Desktops have no public Service, Tailscale sidecar, Kubernetes token or Google login.

The [TailRemote desktop](desktop/README.md) opens in the admin page. Its headless Sway display streams H.264 through Folio’s authenticated WebSocket. Use a browser with H.264 WebCodecs support. Click the desktop to type, or tap **Keyboard** on a touchscreen. Use **Paste** or Ctrl/⌘+V for plain text. People watching the share can see any text you paste.

### Speech Debugger on the Linux desktop

Open a desktop and select **Speech** in the viewer, or press **Ctrl+Alt+D** inside the desktop. The native app runs even in a desktop-only workspace. Select an input before pressing **Record**.

- **Meet** captures the speech batches that reach the desktop while Freefall owns the meeting. Wait for the waveform to update after a pause, then press **Stop**. Normal meeting transcription and commands continue.
- **Viewer mic** lets you test without a call. Press **Record**, turn on **Mic** in the viewer, speak, then turn the mic off and press **Stop**. This input goes only to the debugger. It never requests an action. Mute any separate Meet microphone during tests.

Use **Play** to listen, click the waveform to seek and select **Transcribe** for timestamped text from the desktop’s own offline Whisper Base. **Copy** copies text to the Linux clipboard. **Clear** discards the in-memory clip and transcript. Capture stops after 20 seconds. Connected admin viewers can hear playback. Anyone watching a screen share can see the debugger.

### Talk to Folio from admin

Open the active Meet workspace over HTTPS. After the Listener joins, tap **Talk to Folio**, allow microphone access, speak your request and tap **Send voice**. You can skip the wake word here. Each recording stops after 20 seconds and waits for you to send or cancel it. Switching tabs or meetings discards an unsent clip. The page shows what Folio heard separately from the task result.

Folio sends the recording to the active speech decoder and passes the text to the meeting AI or Freefall. The recording stays out of Meet and the saved transcript. People in Meet can see status messages and changes to a shared desktop. If your Meet microphone is also live, Meet can still hear you separately.

### Use Folio inside Google Meet

To invite Folio from Meet chat, open [Meet invitations](https://folio.syscd.space/invitations) on the tailnet. Download and extract the extension, open `chrome://extensions`, enable Developer mode and choose **Load unpacked**. Select the extracted folder. Reload the invitations page, click **Pair this browser** and reopen your Meet tab. Send `@folio join meeting` in that tab. Admit Folio if Google prompts you.

Only the inviting browser needs pairing. A Listener outside a call cannot read its chat. The extension waits for you to send the invitation and for Meet to show it in chat. It sends Folio the room code, invitation text, message ID and timestamp. The pairing grants permission to request admission for 30 days. Revoke all paired browsers from the invitations page. Developers can build the same unpacked extension with `bun --no-env-file extension/build.js`.

Tell participants before inviting Folio. The invitation appears in **Meet chat** in admin while Folio waits for admission. Wait for Folio’s arrival message in Meet before sending requests. This gives the Listener a boundary between earlier chat history and new messages. Admin shows the new messages and Folio’s replies. A fresh invitation can bring Folio back after it leaves.

Once the Listener is admitted, say “Hey Folio” followed by a request, or send `@Folio` followed by a request in Meet chat. Use your own words. Ask it to sort a list in the open document, present its screen, stop presenting or leave the meeting. The admin page can stay closed.

**Meet requests need a model key.** Without one, you can still transcribe speech, control the desktop manually and use the admin meeting buttons. OpenSky and DeskDive stay off. The Freefall switch is shared by viewers. The admin task field uses the same desktop agent. Read [setup, limitations and privacy](meet/README.md) before enabling model use.

Ending the meeting deletes its pod. When Google Meet reports the bot is alone, Folio deletes the desktop after 90 seconds and leaves Meet after five minutes alone by default. Set Helm `meetAloneMinutes` to adjust the Listener timeout. For a desktop-only meeting the timer starts when the last visible admin page stops reporting presence. Use **Start desktop** to get a fresh desktop. Desktop files disappear when the pod stops, including on a Folio server restart. Notes and transcripts live in PostgreSQL on a separate persistent volume.

### Deployment and verification

On Nostos, the server and transcriber use the `folio` database on shared PostgreSQL. The `folio_app` role owns this database. Each process uses up to four connections. External Secrets builds `folio-shared-db` and the PostgreSQL role credential from the same vault password. Keep the chart's bundled Postgres disabled on Nostos.

The [Folio Application](https://github.com/yurifrl/home-systems/blob/main/k8s/applications/folio.yaml) combines this repository's Helm chart with the personal cluster's gateway and External Secrets configuration. The server reads `ADMIN_PASSWORD`, `GOOGLE_ACCOUNT_1_EMAIL` and `GOOGLE_ACCOUNT_1_PASSWORD` from its Secret. The meeting AI and desktop gateway read `OPENROUTER_API_KEY` from the separate `folio-desktops/folio-freefall` Secret. The database uses `DB_PASSWORD` from the same vault item. No account values belong in Git or image builds.

[Publish Folio](.github/workflows/deploy.yml) builds `meeting-bot` and `meeting-desktop` for amd64 and arm64 and pins the pair in [k8s/values.yaml](k8s/values.yaml). The same pin enables the meeting AI with Helm `meetingAIEnabled`. This keeps Argo CD from starting the new service with a legacy image while GitHub builds the first compatible pair. Argo CD tracks main. [Verify Folio on Kubernetes](.github/workflows/verify.yml) runs before publication in an isolated cluster. It checks authentication, desktop rendering, remote text entry, phone sizing and idle deletion.

A [simulated call](tests/meet/call.html) checks that speaker and incoming WebRTC audio both produce Whisper rows in PostgreSQL. Without a key, a request must report the missing configuration and leave the desktop off. A second call uses a scripted provider in an isolated test image. It checks the handoff, a live video frame before GUI input, a saved edit, status messages in Meet, stop, departure and pod deletion. Google admission, a real model and the personal cluster rollout require separate verification.

## Google Meet on local Kubernetes

Open the [new meeting form](http://127.0.0.1:14782/?new=meet) and follow the [Meet instructions](meet/README.md). The `folio` namespace on the Apple Container cluster `folio-meet` runs the web server and headless Chromium together, plus the transcriber, workspace worker, Whisper and PostgreSQL. The Mac only needs network forwarding for these URLs. Leave the Mac app and Compose stopped.

The deployment helper uses only `.local/folio-meet.kubeconfig`, checks for a loopback API and verifies the node name. It needs kubectl, Helm and Node with `util.parseEnv`. Put the bot account in the ignored `.env` file. Only the server pod receives the first account's email and password. If present, `.local/tailnet.json` configures the second, identity-checked listener for the [private phone URL](#private-meet-access-over-tailscale).

To set up a **new** cluster, run the following from the project root. Skip creation if the cluster already exists. The image commands use the local Docker-compatible CLI (`docker` is the alias for Apple `container` on this machine). The node and images are Linux ARM64.

```sh
mkdir -p .local
KUBECONFIG="$PWD/.local/folio-meet.kubeconfig" container cluster create --name folio-meet --cpus 4 --memory 7G
docker build --target studio -t folio:meet-v1 .
docker build --target speech -t folio-speech:local .
docker pull postgres:18
docker image save --platform linux/arm64 folio:meet-v1 folio-speech:local postgres:18 | docker exec -i folio-meet ctr -n k8s.io images import --platform linux/arm64 -
bash local-kubernetes.sh deploy
bash local-kubernetes.sh forward
```

The last command runs only `kubectl port-forward` on loopback. Keep it running and restart it after the server pod is replaced. Re-run `deploy` after changing credentials. For a new application build, use a fresh image tag in `charts/meeting/values-local.yaml` and import the matching image first. Deploy between calls since a server restart disconnects the bot.

PostgreSQL stores its data inside the single Kubernetes node at `/var/local/folio/folio/folio/postgres`. Data survives a pod replacement. Back up the database before deleting the cluster. This deployment starts with its own database and does not import prior Mac meetings.

## Other self-hosted workspaces

The Helm chart balances Chromium, Whisper and PostgreSQL across available nodes. Single-node installations can still run all three. Adjust CPU and memory requests and limits under `resources` in [values.yaml](charts/meeting/values.yaml) for your expected concurrency. All active Listener browsers share the server pod’s memory limit.

Build the two images and load them into your test cluster. Set the Helm values `image` and `speechImage` to match. The chart expects a Postgres Secret named `folio-db` with a `url` key. The server initializes the schema. Use a dedicated test database.

```sh
docker build --target studio -t folio:dev .
docker build --target speech -t folio-speech:dev .
helm lint charts/meeting
helm template folio charts/meeting
```

For a local Compose installation use `docker compose up --build`. With the default Helm values and release name folio, forward `service/folio-server 14782:4781` on localhost. This mode creates workspaces only. The Meet profile above forwards the server deployment directly because its listeners are private to the pod.

## Mac desktop lab

Open [the meeting workspace](http://127.0.0.1:4781). The local server starts with `bun start`. Use **New meeting** and enter a title. Start a local WebRTC call. Audio from your device is off until you start the microphone.

- **Add step via DeskDive** asks DeskDive to click the board button over MCP. The action is specific to the board layout. DeskDive’s local safety controls stay enabled.
- **Share audio** publishes an audio file to both bots in real time. **Transcribe recording** sends a recording directly to local Whisper. Both paths save text. The desktop and transcript can be viewed side by side.
- **End** closes the call, stops the meeting’s managed desktop and retains notes, canvas and transcript in PostgreSQL. Save files from other desktop applications separately before ending. Only the canvas is synchronized. The page exports JSON.

## Local installation

Stop the service with `bash stop.sh`. The stop script preserves desktop containers. End meetings through the app to stop their desktops. For a fresh Apple Silicon Mac, install Bun, Go, PostgreSQL CLI tools, Apple Containers, Google Chrome, agent-browser, Python 3.12 and uv. Start Apple Containers, then run:

```sh
bun install --frozen-lockfile
mkdir -p .local/deskdive
bash lab/build-relay.sh
container build --target lab -t folio-desktop:lab -f desktop/Dockerfile desktop
uv venv .local/venv --python 3.12
uv pip install --python .local/venv/bin/python -r desktop/requirements.txt
HF_HOME="$PWD/.local/hf" .local/venv/bin/python -c 'from faster_whisper import WhisperModel; WhisperModel("base",device="cpu",compute_type="int8")'
bun start
```

## Local lab security and scope

This is single-user software for a trusted Mac. The local operator can control every active desktop. Keep port 4781 private to the Mac. Keep test desktops free of sensitive accounts.

### Private Meet access over Tailscale

The Kubernetes deployment and Mac launcher read an optional ignored `.local/tailnet.json` containing `{"host":"machine.example.ts.net","login":"owner@example.com"}`. Use the Mac’s full Tailscale DNS name without the trailing dot and the owner's exact login. For multiple tailnets, supply a JSON array of these objects. Each login is accepted only on its paired hostname. Each configured owner can access the same Meet workspace. Redeploy and reconnect the port forward after changes. The additional loopback listener on port 4786 checks the [Tailscale Serve identity header](https://tailscale.com/docs/features/tailscale-serve), host and origin. It allows the owner to use Meet workspaces and their transcripts.

Check `tailscale serve status` for existing routes before enabling `tailscale serve --bg --https=443 http://127.0.0.1:4786`. Open `https://machine.example.ts.net/?new=meet` on a device signed in with the configured identity. Keep the Mac awake and Folio running. To disable this route, run `tailscale serve --https=443 off`.

The local WebRTC room has one operator and two browser bots. Zoom, Slack, email invitations and autonomous voice reasoning are not integrated. The speech service runs multilingual Whisper Base. It uses caller labels and decodes Meet speech at pauses or after roughly twelve seconds of continuous speech. It does not identify individual people sharing a microphone.

The full DeskDive desktop driver runs in the Mac-managed lab. See [runtime and tests](lab/README.md).
