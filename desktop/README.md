# TailRemote desktop

The Kubernetes `desktop` target builds [TailRemote 2.5.1](https://github.com/LewisOrton/tailremote/tree/28e6ea60d7825843161a8447ddccc0a96d4c4b8b) from a checksum-pinned source archive. The upstream [AGPL-3.0 license](https://github.com/LewisOrton/tailremote/blob/28e6ea60d7825843161a8447ddccc0a96d4c4b8b/LICENSE) applies to the modified program. The image includes the license and notices in `/usr/share/doc/tailremote`.

## How it runs

- [folio.patch](folio.patch) adds the `--folio-stream` option to the upstream executable. [stream.c](stream.c) runs TailRemote’s Wayland capture, H.264 encoder and input functions against the pod’s headless Sway display. These changes are available under AGPL-3.0.
- [gateway.js](gateway.js) reserves two interactive `/stream` connections for admins and one independent `/presentation` connection for Meet. Each connection starts its own capture session. Readiness requires a real keyframe. Both routes authenticate the [Folio server](../desktops.js) with a random per-pod key that stays inside the cluster.
- The [viewer](../web/desktop.js) uses WebCodecs over the existing HTTPS ingress. This replaces upstream WebRTC signaling and peer pairing for this deployment. It trades direct media delivery for a single private route that works without exposing pod IPs or adding a relay. Each viewer consumes encoder time and server bandwidth.
- Signed-in admins can use the keyboard, pointer and clipboard directly. Freefall can drive the same screen on behalf of meeting participants. The Meet stream carries only video frames and closes if it receives input. The Google account stays with the Listener. After handoff the desktop receives Meet audio through a separate authenticated request.

## Drive the desktop

Click or tap the target application in the admin desktop. Drag, scroll or type as usual. On touchscreens, tap **Keyboard** to open the on-screen keyboard.

To paste plain text, focus the desktop and press **Ctrl+V** or **⌘V**. On any device you can also select **Paste**, enter or paste the text in the field, then choose **Paste text**. Keep each selection under 16 KiB including JSON encoding. Unicode and line breaks are supported.

The browser sends only what you paste. The gateway uses `wl-copy` in the pod, then TailRemote sends Ctrl+V to the focused application. The text remains on that desktop’s clipboard until replaced or the desktop ends. Everyone watching the presentation can see text pasted into a visible window. Clipboard sync back to your device and file transfer are unavailable.

## Speech Debugger

[Speech Debugger](debugger.py) is a GTK application in Sway. Launch it with **Ctrl+Alt+D**, the Apps picker or the **Speech** shortcut in the TailRemote viewer. See the [recording controls](../README.md#speech-debugger-on-the-linux-desktop).

The [gateway](debug-audio.js) and app use a private Unix socket in the pod’s runtime directory. A four-byte big-endian frame length includes the one-byte message type. Meet batches (1) and optional viewer mic frames (2) carry mono 16 kHz PCM16 little endian to the app. Playback (3) and stop (4) return to audio-capable admin viewers. The Meet presentation stays video-only. The viewer mic requires an explicit click, stops on tab hide or disconnect, and times out after 20 seconds. **Talk to Folio** uses a separate route and is excluded from debugger input.

The app keeps one clip in memory and transcribes on request through the pod's loopback Whisper worker. Results stay in the app unless copied. No model key, meeting connection or external speech service is required.

## Freefall on the meeting desktop

The same image runs in two modes. The private meeting AI Deployment runs `gateway.js --meeting`, accepting only health checks and text events on the cluster network. The desktop namespace NetworkPolicy restricts ingress to the Folio server. This mode has no desktop, Google account or service account token.

A private desktop pod starts on demand with two containers. Only its gateway receives the model key. The display container owns Sway and its applications. They share the Wayland and Sway sockets. The Listener authenticates each desktop request with a separate pod key.

Once Freefall owns the session, the Listener sends 16 kHz mono WAV batches directly to the desktop gateway at `/speech`. The gateway checks the pod key and current handoff revision, then runs the same offline Whisper engine on loopback. The desktop returns timestamped segments. The Listener saves them once and delivers the complete utterance back to Freefall for a decision. A timeout, loss of ownership or invalid response sends the same audio to the standalone speech worker for recovery. The speech endpoint never executes commands. The audio stays in memory.

The server waits for a keyframe from `/display` and a positive `/handoff` response for the current input revision. Handoff probes capture and input locally and sends a synthetic 64×64 image to the model. A handoff reuses a successful vision check for up to two minutes. Switching Freefall off clears that approval. A failed check waits two minutes before retrying. The admin can still use the screen manually. After transfer, `/events` handles decisions independently of `/tasks` so stop and leave remain responsive. Tasks carry a unique ID, original capture time, goal and presentation state. The gateway rejects stale revisions and repeated IDs.

[Freefall](https://github.com/walidboulanouar/freefall/tree/v0.3.2) handles requests inside this pod. [Intake](intake.py) checks whether the utterance is addressed to Folio. A model selects a meeting tool, passes the original request to the [vision agent](agent.py), or does both when explicitly asked to present and work. The agent uses screenshots and general keyboard and pointer actions. The admin form uses the same vision agent.

After a turn changes the screen, Freefall checks the current image alongside recent input from this task before letting the next turn act. Success requires an action, a visual change and a positive screen check. Freefall sends intentional repetitions in the same field together. A separate attempt to retype the same text during a task requires a click or Tab and a visual check for a distinct target. Otherwise the task stops.

Use **Super+Space** to find apps, **Alt+Tab** to switch and **Super+F** for full screen. Manual input interrupts automation. See [model setup and privacy](../meet/README.md#computer-use).

## Build and verify

From the repository root, run the following in a Docker-compatible build environment.

```sh
docker build --target desktop -t meeting-desktop:check desktop
docker run --rm --network none --memory 768m --cpus 1 \
  -e FOLIO_DESKTOP_KEY=disposable-build-test meeting-desktop:check /opt/folio/test.sh
```

The [image recipe](Dockerfile), [compositor settings](sway.conf), startup scripts and all modifications live in this directory. The separate `lab` target supports the older Mac DeskDive board and is never selected by the Kubernetes release.

## OpenSky and Freefall on Linux

These optional lab images share the X11 display and PulseAudio devices. OpenSky, DeskDive and Freefall's native client are absent from the published TailRemote desktop.

| Docker target | Linux platforms | Applications |
| --- | --- | --- |
| `opensky-arm64` | arm64 | [OpenSky 0.9.18](https://github.com/saadkamal/opensky/releases/tag/v0.9.18) |
| `freefall-arm64` | arm64 | [Freefall 0.3.2](https://github.com/walidboulanouar/freefall/releases/tag/v0.3.2) client and server |
| `agent-lab` | amd64, arm64 | Both |

On ARM64, the build packages OpenSky's locked production dependencies with Electron 45.7.0 for Linux ARM64. It compiles Freefall's Rust client with PipeWire and installs the Python server in a private virtual environment. On amd64, the [installer](install-agents.sh) verifies and unpacks the upstream binary releases.

### ARM64

Build from the repository root and run the [offline checks](test-agents.sh). Each test starts a virtual screen, checks the native executable headers and verifies the selected app. Freefall sends only the disposable display to its scripted local server in dry-run mode.

```sh
for app in opensky freefall; do
  docker build --platform linux/arm64 --target "$app-arm64" -t "folio-$app:arm64" desktop
  docker run --rm -i --platform linux/arm64 --network none "folio-$app:arm64" \
    dbus-run-session -- bash -s -- "$app" < desktop/test-agents.sh
done
docker build --platform linux/arm64 --target agent-lab -t folio-agent-lab:arm64 desktop
docker run --rm -i --platform linux/arm64 --network none folio-agent-lab:arm64 \
  dbus-run-session -- bash -s < desktop/test-agents.sh
```

### AMD64

Run the following from the repository root on a host with space for an amd64 build. The test desktop has no network, host display, meeting credentials or external model. It starts with a blank profile.

```sh
docker build --platform linux/amd64 --target agent-lab -t folio:agent-lab desktop
docker run --rm -d --platform linux/amd64 --network none --name folio-agents folio:agent-lab
docker exec folio-agents timeout 30 sh -c 'until pactl get-default-source 2>/dev/null | grep -qx meeting.monitor; do sleep 1; done'
docker exec -d folio-agents opensky --ozone-platform=x11 --disable-gpu --disable-dev-shm-usage
docker exec folio-agents timeout 30 xdotool search --sync --onlyvisible --name Opensky
docker exec -d folio-agents freefall brain --only-named-hosted --provider fake:demo --stt fake:demo
```

Once the server starts, run the following **only in this disposable offline lab**. The `--yes` flag allows the client to send the virtual screen to the scripted server on loopback. The dry run checks capture and command handling without real input or a model key.

```sh
docker exec folio-agents freefall client --mode dry-run --yes --text "Describe this desktop" --seconds 10
docker stop folio-agents
```

### Compatibility with the meeting desktop

- On X11, OpenSky passed its screen check and typed into Mousepad using a local command. Its Linux package needs extra setup for voice. [Experimental Sway mode](https://github.com/saadkamal/opensky/blob/v0.9.18/docs/linux.md#niri-and-sway) limits commands to scrolling, screenshots, opening apps and labels. The screenshot command failed its focus check in the headless lab.
- Freefall captured X11 in dry-run mode. Its [native Wayland client](https://github.com/walidboulanouar/freefall/blob/v0.3.2/clients/linux/src/lib.rs#L10-L14) requires a screen capture portal and PipeWire. The minimal Sway pod lacks that portal.
- The separate [Freefall server](https://github.com/walidboulanouar/freefall/blob/v0.3.2/protocol/freefall-protocol.v1.json#L6-L25) accepted a 1280 × 720 Sway JPEG and synthetic audio from `meeting.monitor` resampled to 24 kHz mono PCM16. Scripted speech and planning produced five dry-run commands. This experiment stays in the lab. The meeting desktop runs its own Freefall brain.
