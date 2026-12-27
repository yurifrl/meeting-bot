# TailRemote desktop

The Kubernetes `desktop` target builds [TailRemote 2.5.1](https://github.com/LewisOrton/tailremote/tree/28e6ea60d7825843161a8447ddccc0a96d4c4b8b) from a checksum-pinned source archive. The upstream [AGPL-3.0 license](https://github.com/LewisOrton/tailremote/blob/28e6ea60d7825843161a8447ddccc0a96d4c4b8b/LICENSE) applies to the modified program. The image includes the license and notices in `/usr/share/doc/tailremote`.

## How it runs

- [folio.patch](folio.patch) adds the `--folio-stream` option to the upstream executable. [stream.c](stream.c) runs TailRemote’s Wayland capture, H.264 encoder and input functions against the pod’s headless Sway display. These changes are available under AGPL-3.0.
- [gateway.js](gateway.js) starts a capture session for each viewer, up to two per desktop. Readiness requires a real keyframe. The gateway accepts a random per-pod key from the [Folio server](../desktops.js). The key stays inside the cluster.
- The [viewer](../web/desktop.js) uses WebCodecs over the existing HTTPS ingress. This replaces upstream WebRTC signaling and peer pairing for this deployment. It trades direct media delivery for a single private route that works without exposing pod IPs or adding a relay. Each viewer consumes encoder time and server bandwidth.
- Only the signed-in admin can connect. The browser sends pointer, key and text events. Clipboard, file transfer and desktop audio are outside this integration. The Google account and meeting audio stay with the separate bot.

## Build and verify

From the repository root, run the following in a Docker-compatible build environment.

```sh
docker build --target desktop -t meeting-desktop:check desktop
docker run --rm --network none --memory 768m --cpus 1 \
  -e FOLIO_DESKTOP_KEY=disposable-build-test meeting-desktop:check /opt/folio/test.sh
```

The [image recipe](Dockerfile), [compositor settings](sway.conf), startup scripts and all modifications live in this directory. The separate `lab` target supports the older Mac DeskDive board and is never selected by the Kubernetes release.
