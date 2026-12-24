# Meeting runtime

The Folio server owns the local room. There is no separate room launcher. The database allocates each meeting a stable loopback VNC port. The meeting ID determines its Linux container and isolated Chrome session names. A caller ticket is consumed on WebSocket upgrade. Reopening the room takes over the caller seat.

- `runtime.js` starts both roles independently, signals WebRTC, and sends audio to the speech worker and Linux meeting sink. The TURN relay only accepts loopback peers.
- `lab/peer.js` supplies caller, scribe and presenter connections. The caller can swap between WebRTC video and direct noVNC control. The session shows connection events and replies.
- `lab/frames.py` and `lab/desk.py` use DeskDive over MCP. Actual desktop observations are published as a low-frame-rate video track.
- `board.js` connects the native Tk board over the container process streams. Postgres revision checks guard against stale writes. Existing desktops built before the workspace image lack this protocol. New meetings use the workspace image.
- The local speech endpoint accepts POSTed audio at port 4783. The transcriber receives per-participant audio at port 4784 and writes final segments. The WebRTC desktop path plays PCM into the meeting sink via pacat. The standalone transport test on port 4785 is independent of the integrated WebRTC path.

## Verification

Run `bun test` for the tool and audio contracts. To check the whole flow, create a meeting on port 4781. In chat send `/block Checkout`, then click **Add step via DeskDive**. Both blocks should be visible on the Linux desktop and in the page canvas. Choose **Take control**, type a third label in the desktop entry and press Enter. Open the editor, then close it. Use **Share audio** with a synthetic WAV and inspect the transcript. End the meeting, reload and check that the three blocks and speech are retained.

During development this passed in isolated Chrome with a 1280 by 720 video track, actual DeskDive pointer input, interactive noVNC and the synthetic recording. Chrome’s fake microphone device sent silence. The audio-file WebRTC track worked. Physical microphone capture was not tested. DeskDive required local confirmation for an attempted text action. No external provider or company account was connected.
