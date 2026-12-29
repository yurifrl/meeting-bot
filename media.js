// Inbound audio frames for local workers.
export const routes = {
  desktop: "audio",
  transcriber: "per_participant_audio",
};
export function streamSettings(role, url) {
  if (!Object.hasOwn(routes, role)) throw Error("Unknown role");
  return { [routes[role]]: { url, sample_rate: 16000 } };
}
export function decode(role, { trigger, data }) {
  const separated = role === "transcriber";
  if (
    trigger !==
      (separated ? "realtime_audio.per_participant" : "realtime_audio.mixed") ||
    data.sample_rate !== 16000 ||
    typeof data.chunk !== "string" ||
    (separated &&
      (!data.participant_uuid || !Number.isSafeInteger(data.timestamp_ms)))
  )
    throw Error("Unexpected PCM frame");
  const pcm = Buffer.from(data.chunk, "base64");
  if (!pcm.length || pcm.length % 2 || pcm.length > 320000)
    throw Error("Invalid PCM size");
  return {
    pcm,
    at: data.timestamp_ms,
    who: separated ? data.participant_uuid : "mix",
  };
}
export function wav(pcm) {
  const head = Buffer.alloc(44);
  head.write("RIFF");
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16000, 24);
  head.writeUInt32LE(32000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}
export function bufferSpeech(emit, seconds = 5) {
  const buffers = new Map();
  function flush(who) {
    const b = buffers.get(who);
    if (!b) return;
    buffers.delete(who);
    emit(who, b.at, wav(Buffer.concat(b.chunks)));
  }
  return {
    flush,
    push({ who, pcm, at }) {
      if (!buffers.has(who)) buffers.set(who, { at, size: 0, chunks: [] });
      const b = buffers.get(who);
      b.chunks.push(pcm);
      b.size += pcm.length;
      if (b.size >= seconds * 32000) flush(who);
    },
    end() {
      for (const who of buffers.keys()) flush(who);
    },
  };
}

export function speechFrame(chunk, speaker, timestamp_ms) {
  return JSON.stringify({
    trigger: "realtime_audio.per_participant",
    data: {
      participant_uuid: speaker,
      timestamp_ms,
      sample_rate: 16000,
      chunk,
    },
  });
}
