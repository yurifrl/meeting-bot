import { createServer } from "node:net";
import { chmodSync } from "node:fs";

// Private GTK socket: uint32 BE length (including the tag), tag, mono 16 kHz
// signed PCM16 LE. Only a connected debugger gets samples. Never retain audio
// for a future connection or block the Listener on an unresponsive UI.
export function debugAudio(runtime, playback) {
  let client;
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (client) return socket.destroy();
    client = socket;
    socket.on("close", () => {
      client = undefined;
      playback(Buffer.of(4));
    });

    // A read may span several frames, or only part of a length prefix.
    let length;
    socket.on("readable", () => {
      while (!socket.destroyed) {
        if (!length) {
          const prefix = socket.read(4);
          if (!prefix) return;
          if (prefix.length !== 4) return socket.destroy();
          length = prefix.readUInt32BE();
          if (length > 640001 || length % 2 !== 1) return socket.destroy();
        }
        const packet = socket.read(length);
        if (!packet) return;
        if (packet.length !== length || packet[0] !== (length === 1 ? 4 : 3))
          return socket.destroy();
        playback(packet);
        length = 0;
      }
    });
  });
  const unavailable = () => console.error("Audio debugger socket unavailable");
  server.on("error", unavailable);
  const path = runtime + "/debug-audio.sock";
  try {
    server.listen(path, () => {
      try {
        chmodSync(path, 0o600);
      } catch {
        server.close();
        unavailable();
      }
    });
  } catch {
    unavailable();
  }

  function forward(tag, samples) {
    if (!client?.writable || client.writableNeedDrain) return;
    const frame = Buffer.allocUnsafe(5 + samples.length);
    frame.writeUInt32BE(1 + samples.length);
    frame[4] = tag;
    frame.set(samples, 5);
    try {
      client.write(frame);
    } catch {
      client.destroy();
    }
  }
  return {
    server,
    meet: (samples) => forward(1, samples),
    microphone(packet) {
      if (
        packet[0] !== 2 ||
        packet.length < 3 ||
        packet.length > 8193 ||
        packet.length % 2 !== 1
      )
        return false;
      forward(2, packet.subarray(1));
      return true;
    },
  };
}
