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
  return pcmWav(pcm16(samples.subarray(0, frames)));
}

function pcm16(samples) {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const pcm = Math.max(
      -32768,
      Math.min(32767, Math.round(samples[i] * 32768)),
    );
    view.setInt16(2 * i, pcm, true);
  }
  return bytes;
}

export function pcmWav(pcm) {
  const bytes = new Uint8Array(44);
  const view = new DataView(bytes.buffer);
  const ascii = new TextEncoder();
  bytes.set(ascii.encode("RIFF"));
  view.setUint32(4, 36 + pcm.byteLength, true);
  bytes.set(ascii.encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set(ascii.encode("data"), 36);
  view.setUint32(40, pcm.byteLength, true);
  return new Blob([bytes, pcm], { type: "audio/wav" });
}

function stopTracks(stream) {
  for (const track of stream.getTracks()) track.stop();
}

// The viewer streams 16 kHz audio without keeping a recording. Talk to Folio
// retains device-rate samples until the operator explicitly sends them.
export function microphone(window, { onSamples, onStream, onLimit, onError }) {
  let audio, stream, node, timer, samples;
  let length = 0;
  let stopped = false;

  function stop() {
    if (stopped) return;
    stopped = true;
    window.clearTimeout(timer);
    if (stream) stopTracks(stream);
    node?.port.close();
    audio?.close().catch(() => {});
  }
  function limit() {
    if (stopped) return;
    stop();
    onLimit();
  }
  function fail(message) {
    if (stopped) return;
    stop();
    onError(message);
  }
  async function start() {
    if (stopped || audio) return;
    const devices = window.navigator.mediaDevices;
    if (!devices?.getUserMedia || !window.AudioWorkletNode)
      return fail(
        "Microphone unavailable. Use a supported browser over HTTPS.",
      );
    try {
      audio = new window.AudioContext(
        onStream ? { sampleRate: rate } : undefined,
      );
      if (onStream && audio.sampleRate !== rate)
        return fail("This browser cannot stream 16 kHz audio.");
      await Promise.all([
        audio.resume(),
        audio.audioWorklet.addModule("/microphone.js"),
      ]);
      if (stopped) return;
      stream = await devices.getUserMedia({
        // Call processing can clip loud syllables and suppress quiet consonants.
        audio: {
          channelCount: 1,
          autoGainControl: false,
          noiseSuppression: false,
          echoCancellation: false,
        },
      });
      // Permission can resolve after Cancel, a tab change or a meeting switch.
      if (stopped) return stopTracks(stream);
      timer = window.setTimeout(limit, seconds * 1000);
      const disconnected = () => fail("Microphone disconnected. Try again.");
      stream.getAudioTracks()[0].onended = disconnected;
      node = new window.AudioWorkletNode(audio, "folio-microphone", {
        channelCount: 1,
        channelCountMode: "explicit",
      });
      node.onprocessorerror = disconnected;
      const capacity = seconds * audio.sampleRate;
      if (!onStream) samples = new Float32Array(capacity);
      node.port.onmessage = ({ data }) => {
        if (stopped || !data.length) return;
        const block = data.subarray(0, capacity - length);
        if (onStream) onStream(pcm16(block));
        else samples.set(block, length);
        length += block.length;
        if (samples) onSamples(samples.subarray(0, length), audio.sampleRate);
        if (length === capacity) limit();
      };
      audio.createMediaStreamSource(stream).connect(node);
      node.connect(audio.destination);
    } catch (error) {
      fail(
        error.name === "NotAllowedError"
          ? "Allow microphone access in your browser and try again."
          : "Could not open the microphone. Check your input and try again.",
      );
    }
  }
  async function wav() {
    if (!length || !samples) throw Error("No microphone audio. Try again.");
    return voiceWav(samples.subarray(0, length), audio.sampleRate);
  }
  return { start, stop, wav };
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
    clip.mic.stop();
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
  function record() {
    lastSent = undefined;
    button.disabled = true;
    cancel.hidden = false;
    status.textContent = "Opening microphone…";
    let elapsed;
    const mic = microphone(window, {
      onSamples(samples, sampleRate) {
        if (elapsed === undefined) {
          label.textContent = "Send voice";
          status.textContent = "Recording…";
          panel.setAttribute("data-recording", "");
          button.disabled = clock.hidden = false;
        }
        const time = Math.floor(samples.length / sampleRate);
        if (time !== elapsed) {
          elapsed = time;
          clock.textContent = elapsed + " / " + seconds + " s";
        }
      },
      onLimit() {
        if (elapsed === undefined)
          return reset("No microphone audio. Check your input.");
        stop();
        status.textContent = "Recording stopped. Send or cancel.";
      },
      onError: reset,
    });
    clip = { meeting, mic };
    return mic.start();
  }
  async function submit() {
    const current = clip;
    stop();
    button.disabled = cancel.hidden = clock.hidden = true;
    status.textContent = "Sending voice…";
    try {
      const wav = await current.mic.wav();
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
