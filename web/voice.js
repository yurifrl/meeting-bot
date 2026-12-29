const rate = 16000;
const seconds = 20;

// Let Web Audio resample at the end, so the live context can match the device.
export async function voiceWav(samples, inputRate) {
  const frames = Math.min(
    seconds * rate,
    Math.floor((samples.length * rate) / inputRate),
  );
  if (!frames) throw Error("No microphone audio. Try again.");
  if (inputRate !== rate) {
    const output = new OfflineAudioContext(1, frames, rate);
    const source = output.createBufferSource();
    source.buffer = output.createBuffer(1, samples.length, inputRate);
    source.buffer.copyToChannel(samples, 0);
    source.connect(output.destination);
    source.start();
    samples = (await output.startRendering()).getChannelData(0);
  }
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  const ascii = new TextEncoder();
  bytes.set(ascii.encode("RIFF"));
  view.setUint32(4, bytes.length - 8, true);
  bytes.set(ascii.encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set(ascii.encode("data"), 36);
  view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) {
    const pcm = Math.max(
      -32768,
      Math.min(32767, Math.round(samples[i] * 32768)),
    );
    view.setInt16(44 + 2 * i, pcm, true);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

function stopTracks(stream) {
  for (const track of stream.getTracks()) track.stop();
}

export function voiceRecorder(panel, send) {
  const document = panel.ownerDocument;
  const window = document.defaultView;
  const button = panel.querySelector("#voiceButton");
  const label = button.querySelector("span");
  const cancel = panel.querySelector("#voiceCancel");
  const clock = panel.querySelector("#voiceTime");
  const status = panel.querySelector("#voiceStatus");
  let meeting, clip, lastSent;

  function stop() {
    if (clip.stopped) return;
    clip.stopped = true;
    window.clearTimeout(clip.limit);
    if (clip.stream) stopTracks(clip.stream);
    if (clip.node) clip.node.port.close();
    clip.audio?.close().catch(() => {});
    panel.removeAttribute("data-recording");
  }
  function reset(message) {
    stop();
    clip = null;
    label.textContent = "Talk to Folio";
    button.disabled = false;
    cancel.hidden = clock.hidden = true;
    status.textContent = message;
  }
  function discard() {
    if (clip && !clip.sent) reset("Recording discarded.");
  }
  function limit() {
    stop();
    if (!clip.length) return reset("No microphone audio. Check your input.");
    status.textContent = "Recording stopped. Send or cancel.";
  }
  async function record() {
    const devices = window.navigator.mediaDevices;
    if (!devices?.getUserMedia || !window.AudioWorkletNode) {
      status.textContent =
        "Microphone unavailable. Use a supported browser over HTTPS.";
      return;
    }
    const current = { meeting, length: 0 };
    lastSent = undefined;
    clip = current;
    button.disabled = true;
    cancel.hidden = false;
    status.textContent = "Opening microphone…";
    try {
      const audio = new window.AudioContext();
      current.audio = audio;
      await Promise.all([
        audio.resume(),
        audio.audioWorklet.addModule("/microphone.js"),
      ]);
      if (clip !== current) return;
      const stream = await devices.getUserMedia({
        // Capture a short, unprocessed dictation sample. Call processing can
        // clip loud syllables and suppress quiet consonants at the end.
        audio: {
          channelCount: 1,
          autoGainControl: false,
          noiseSuppression: false,
          echoCancellation: false,
        },
      });
      // Permission can resolve after Cancel, a tab change or a meeting switch.
      if (clip !== current) return stopTracks(stream);
      current.stream = stream;
      current.limit = window.setTimeout(limit, seconds * 1000);
      const failed = () => {
        if (clip === current && !current.stopped)
          reset("Microphone disconnected. Try again.");
      };
      stream.getAudioTracks()[0].onended = failed;
      const node = new window.AudioWorkletNode(audio, "folio-microphone", {
        channelCount: 1,
        channelCountMode: "explicit",
      });
      current.node = node;
      node.onprocessorerror = failed;
      const samples = new Float32Array(seconds * audio.sampleRate);
      current.samples = samples;
      node.port.onmessage = ({ data }) => {
        if (clip !== current || current.stopped) return;
        if (!current.length) {
          label.textContent = "Send voice";
          status.textContent = "Recording…";
          panel.setAttribute("data-recording", "");
          button.disabled = clock.hidden = false;
        }
        const block = data.subarray(0, samples.length - current.length);
        samples.set(block, current.length);
        current.length += block.length;
        const elapsed = Math.floor(current.length / audio.sampleRate);
        if (elapsed !== current.elapsed) {
          current.elapsed = elapsed;
          clock.textContent = elapsed + " / " + seconds + " s";
        }
        if (current.length === samples.length) limit();
      };
      audio.createMediaStreamSource(stream).connect(node);
      node.connect(audio.destination);
    } catch (error) {
      if (clip === current)
        reset(
          error.name === "NotAllowedError"
            ? "Allow microphone access in your browser and try again."
            : "Could not open the microphone. Check your input and try again.",
        );
    }
  }
  async function submit() {
    const current = clip;
    stop();
    button.disabled = cancel.hidden = clock.hidden = true;
    status.textContent = "Sending voice…";
    try {
      const wav = await voiceWav(
        current.samples.subarray(0, current.length),
        current.audio.sampleRate,
      );
      if (clip !== current) return;
      current.sent = true;
      const { id, text } = await send(current.meeting, wav);
      if (current.meeting === meeting) lastSent = id;
      reset(current.meeting === meeting ? "Folio heard “" + text + "”" : "");
    } catch (error) {
      if (clip === current)
        reset(
          error.status
            ? error.message
            : "Could not confirm delivery. Check the meeting before trying again.",
        );
    }
  }
  button.onclick = () => {
    if (!meeting || document.hidden || button.disabled) return;
    return clip ? submit() : record();
  };
  cancel.onclick = discard;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) discard();
  });
  window.addEventListener("pagehide", discard);
  window.addEventListener("hashchange", discard);
  return {
    discard,
    show(id, ignoredVoice) {
      if (lastSent && lastSent === ignoredVoice) {
        status.textContent += " · No action identified.";
        lastSent = undefined;
      }
      if (meeting === id) return;
      lastSent = undefined;
      discard();
      meeting = id;
      panel.hidden = !id;
      if (!clip) status.textContent = "";
    },
  };
}
