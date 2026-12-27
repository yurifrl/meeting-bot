# TailRemote desktop

The Kubernetes `desktop` target builds [TailRemote 2.5.1](https://github.com/LewisOrton/tailremote/tree/28e6ea60d7825843161a8447ddccc0a96d4c4b8b) from a checksum-pinned source archive. The upstream [AGPL-3.0 license](https://github.com/LewisOrton/tailremote/blob/28e6ea60d7825843161a8447ddccc0a96d4c4b8b/LICENSE) applies to the modified program. The image includes the license and notices in `/usr/share/doc/tailremote`.

## How it runs

- [folio.patch](folio.patch) adds the `--folio-stream` option to the upstream executable. [stream.c](stream.c) runs TailRemote’s Wayland capture, H.264 encoder and input functions against the pod’s headless Sway display. These changes are available under AGPL-3.0.
- [gateway.js](gateway.js) starts a capture session for each viewer, up to two per desktop. Readiness requires a real keyframe. The gateway accepts a random per-pod key from the [Folio server](../desktops.js). The key stays inside the cluster.
- The [viewer](../web/desktop.js) uses WebCodecs over the existing HTTPS ingress. This replaces upstream WebRTC signaling and peer pairing for this deployment. It trades direct media delivery for a single private route that works without exposing pod IPs or adding a relay. Each viewer consumes encoder time and server bandwidth.
- Signed-in admins can use the keyboard, pointer and clipboard directly. Freefall can drive the same screen on behalf of meeting participants. A presentation in Meet is read-only. The Google account and meeting audio stay with the separate bot.

## Drive the desktop

Click or tap the target application in the admin desktop. Drag, scroll or type as usual. On touchscreens, tap **Keyboard** to open the on-screen keyboard.

To paste plain text, focus the desktop and press **Ctrl+V** or **⌘V**. On any device you can also select **Paste**, enter or paste the text in the field, then choose **Paste text**. Keep each selection under 16 KiB including JSON encoding. Unicode and line breaks are supported.

The browser sends only what you paste. The gateway uses `wl-copy` in the pod, then TailRemote sends Ctrl+V to the focused application. The text remains on that desktop’s clipboard until replaced or the desktop ends. Everyone watching the presentation can see text pasted into a visible window. Clipboard sync back to your device and file transfer are unavailable.

## Freefall on the meeting desktop

New desktops enable [Freefall 0.3.2 instant commands](https://github.com/walidboulanouar/freefall/blob/v0.3.2/src/freefall/instant.py) after an offline startup check. [The adapter](actions.py) translates recognized phrases into TailRemote input for the focused application. It runs locally on amd64 and arm64 with no model, external API key, capture portal or extra listening port. The image includes Freefall's license in `/usr/share/doc/freefall`.

- Try `type "Meeting notes"`, `press enter`, `press control+s`, `undo`, `scroll down`, `page up`, `zoom in` or `double click`. Clicks use the current pointer. Use quotes for literal text with punctuation. Commands are limited to 120 characters in the admin page.
- Choose **Review in Freefall** on a short Google Meet transcript line. The editor strips “Freefall” or “Free fall” at the start when present. Correct any speech recognition errors before pressing **Run**. The Listener uses Folio's existing transcription. Addressed Folio requests use the separate [Listener tools](../meet/README.md). The desktop receives no raw meeting audio.
- The switch is shared by both viewers of a desktop. Switching off cancels pending Freefall input and leaves manual controls available. The server remembers the off switch across desktop replacements for the same meeting. An unavailable engine leaves manual controls available, too. The admin shortcut field accepts instant commands. Use addressed requests in Meet for computer use.
- In Meet, try `@Folio open a browser` or `@Folio write a poem and save it`. The authenticated `/freefall` endpoint accepts a single task and the current switch revision. [Freefall’s desktop adapter](agent.py) captures this pod’s screen with grim, sends it to the configured model, applies bounded input through Sway, wtype and TailRemote, and checks the result. This takes no viewer slot. See [model configuration and privacy](../meet/README.md#computer-use).
- The Kubernetes pod runs the same image twice. Sway and its apps have no model or gateway credentials. The gateway connects over shared Wayland and Sway sockets. Only the gateway receives the dedicated Freefall Secret. The isolated image smoke test starts both processes in a single container with a scripted provider.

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
- The separate [Freefall server](https://github.com/walidboulanouar/freefall/blob/v0.3.2/protocol/freefall-protocol.v1.json#L6-L25) accepted a 1280 × 720 Sway JPEG and synthetic audio from `meeting.monitor` resampled to 24 kHz mono PCM16. Scripted speech and planning produced five dry-run commands. This experiment stays in the lab. The meeting desktop runs its own Freefall brain and retains local shortcuts.
