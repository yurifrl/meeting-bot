# Meeting runtime

The Folio server owns the local room. There is no separate room launcher. The meeting ID determines its Linux container and isolated Chrome session names. A caller ticket is consumed on WebSocket upgrade. Reopening the room takes over the caller seat.

- `runtime.js` starts both roles independently, signals WebRTC, and sends audio to the speech worker and Linux meeting sink. The TURN relay only accepts loopback peers.
- `lab/peer.js` supplies caller, scribe and presenter connections. The caller watches the WebRTC video track. A dedicated data channel connects the **Add step via DeskDive** button to the presenter and returns its result.
- `lab/frames.py` and `lab/desk.py` use DeskDive over MCP. Actual desktop observations are published as a low-frame-rate video track.
- `board.js` connects the native Tk board over the container process streams. Postgres revision checks guard against stale writes. Existing desktops built before the workspace image lack this protocol. New meetings use the workspace image.
- The local speech endpoint accepts POSTed audio at port 4783. The transcriber receives per-participant audio at port 4784 and writes final segments. The WebRTC desktop path plays PCM into the meeting sink via pacat. The standalone transport test on port 4785 is independent of the integrated WebRTC path.

## Verification

Run `bun test` for the board and audio contracts. To check the whole flow, create a meeting on port 4781. Use **Edit notes** to write a note and **＋ Block** to add a block named Checkout. Click **Add step via DeskDive**. Both blocks should be visible on the Linux desktop and in the page canvas. Use **Share audio** with a synthetic WAV and inspect the transcript. End the meeting, reload and check that the notes, blocks and speech are retained.

During development this passed in isolated Chrome with a 1280 by 720 video track, actual DeskDive pointer input and the synthetic recording. Chrome’s fake microphone device sent silence. The audio-file WebRTC track worked. Physical microphone capture was not tested. DeskDive required local confirmation for an attempted text action. No external provider or company account was connected.
