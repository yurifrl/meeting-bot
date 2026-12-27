# Folio

## Personal Kubernetes deployment

Open [Folio administration](https://folio.syscd.space/) on the personal tailnet and sign in with the Folio admin password. Create a meeting with just a title to open a Linux desktop. Add a Google Meet link to also request transcription. The bot signs in automatically using its configured account. The Listener runs headlessly and can present this meeting’s desktop on request.

Joining Meet starts transcription and chat without a desktop. The first request to share the screen, use Freefall or start the desktop creates one temporary pod for that meeting. The first request may take longer while Kubernetes starts the pod. Opening admin alone leaves the desktop stopped. The existing gateway handles tailnet access. Desktops have no public Service, Tailscale sidecar, Kubernetes token or Google credentials.

The [TailRemote desktop](desktop/README.md) opens in the admin page. Its headless Sway display streams H.264 through Folio’s authenticated WebSocket. Use a browser with H.264 WebCodecs support. Click the desktop to type, or tap **Keyboard** on a touchscreen. Use **Paste** or Ctrl/⌘+V for plain text. People watching the share can see any text you paste.

### Use Folio inside Google Meet

Once the Listener is admitted, anyone in the meeting can send these messages in Meet chat. The admin page can stay closed.

| Message | Result |
| --- | --- |
| `@Folio start desktop` | Start the desktop without presenting. Repeated requests use the same desktop. |
| `@Folio share screen` | Start the desktop if needed and present it in Meet. This uses one of its two viewer slots. |
| `@Folio open a browser` | Freefall opens NetSurf inside this meeting’s desktop. Try `@Folio open https://example.com/ in the browser` to visit a public page. |
| `@Folio write me a poem` | Freefall opens Mousepad and types into a new document. Share the desktop to see it in Meet. |
| `@Folio stop sharing` | Cancel a pending share or stop an active presentation. Keep the desktop and transcription running. |
| `@Folio leave` | Leave the call and finish saving the transcript. Rejoin explicitly with **Reconnect** or submit a fresh Meet link. |

You can also say “Folio, write me a poem.” The name and request must appear together in a saved Whisper segment or Meet caption. The Listener forwards addressed requests to Freefall inside the meeting desktop. Opening the browser works locally without a model key. Navigation and writing send the desktop screen and request to the configured vision provider. Inform participants before enabling it. See [Meet setup and privacy](meet/README.md).

**Freefall** starts on for each new meeting. OpenSky and DeskDive stay off. Enter a local command such as `type "Hello"`, `scroll down` or `press control+s` and choose **Run**. In Meet, say “scroll down” and select **Review in Freefall** beside the transcript line. The name “Freefall” is optional. Check the command before pressing **Run**. The switch below the desktop affects all viewers of that desktop and survives page reloads.

Ending the meeting deletes its pod. When Google Meet reports the bot is alone, Folio deletes the desktop after 90 seconds and leaves Meet after five minutes alone by default. Set Helm `meetAloneMinutes` to adjust the Listener timeout. For a desktop-only meeting the timer starts when the last visible admin page stops reporting presence. Use **Start desktop** to get a fresh desktop. Desktop files disappear when the pod stops, including on a Folio server restart. Notes and transcripts live in PostgreSQL on a separate persistent volume.

### Deployment and verification

The [Folio Application](https://github.com/yurifrl/home-systems/blob/main/k8s/applications/folio.yaml) combines this repository's Helm chart with the personal cluster's gateway and External Secrets configuration. The server reads `ADMIN_PASSWORD`, `GOOGLE_ACCOUNT_1_EMAIL` and `GOOGLE_ACCOUNT_1_PASSWORD` from its Secret. The model uses the optional `OPENROUTER_API_KEY` field in the same Secret. The database uses `DB_PASSWORD` from the same vault item. No account values belong in Git or image builds.

[Publish Folio](.github/workflows/deploy.yml) builds `meeting-bot` and `meeting-desktop` for amd64 and arm64 and pins the pair in [k8s/values.yaml](k8s/values.yaml). Argo CD tracks main. [Verify Folio on Kubernetes](.github/workflows/verify.yml) runs before publication in an isolated cluster. It checks authentication, desktop rendering, remote text entry, phone sizing and idle deletion.

A [simulated call](tests/meet/call.html) plays synthetic speech twice, first through the private speaker and then over a real WebRTC connection using the [local TURN relay](lab/relay). It checks two Whisper rows in PostgreSQL with no captions or desktop. A chat request then starts the desktop and shares a video frame. A separate addressed caption opens the browser via Freefall while admin is closed. The test stops the video track, leaves via chat and verifies pod deletion. The simulated pages and relay run on loopback with dummy credentials. A live call is still needed to check Google admission and changes to Meet’s interface.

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
- Type `/block Order API` in chat to add a block, `/note Follow up with design` to record a note, `/notes` to read notes or `/last` for the latest transcript segment. These are deterministic tools. Chat commands are separate from speech.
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
uv pip install --python .local/venv/bin/python -r requirements.txt
HF_HOME="$PWD/.local/hf" .local/venv/bin/python -c 'from faster_whisper import WhisperModel; WhisperModel("tiny",device="cpu",compute_type="int8")'
bun start
```

## Local lab security and scope

This is single-user software for a trusted Mac. The local operator can control every active desktop. Keep port 4781 private to the Mac. Keep test desktops free of sensitive accounts.

### Private Meet access over Tailscale

The Kubernetes deployment and Mac launcher read an optional ignored `.local/tailnet.json` containing `{"host":"machine.example.ts.net","login":"owner@example.com"}`. Use the Mac’s full Tailscale DNS name without the trailing dot and the owner's exact login. For multiple tailnets, supply a JSON array of these objects. Each login is accepted only on its paired hostname. Each configured owner can access the same Meet workspace. Redeploy and reconnect the port forward after changes. The additional loopback listener on port 4786 checks the [Tailscale Serve identity header](https://tailscale.com/docs/features/tailscale-serve), host and origin. It allows the owner to use Meet workspaces and their transcripts.

Check `tailscale serve status` for existing routes before enabling `tailscale serve --bg --https=443 http://127.0.0.1:4786`. Open `https://machine.example.ts.net/?new=meet` on a device signed in with the configured identity. Keep the Mac awake and Folio running. To disable this route, run `tailscale serve --https=443 off`.

The local WebRTC room has one operator and two browser bots. Zoom, Slack, email invitations and autonomous voice reasoning are not integrated. The speech service runs multilingual Whisper tiny. It uses fixed-length windows and caller labels. It does not identify individual people sharing a microphone.

The full DeskDive desktop driver runs in the Mac-managed lab. See [runtime and tests](lab/README.md).
