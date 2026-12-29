import { expect, mock, test } from "bun:test";
import { wav } from "../media.js";
import { voiceRecorder, voiceWav } from "./voice.js";

test("microphone WAV matches the server's signed 16 kHz mono format", async () => {
  const blob = await voiceWav(Float32Array.of(-2, -0.5, 0, 0.5, 2), 16000);
  const pcm = new Int16Array([-32768, -16384, 0, 16384, 32767]);
  expect(blob.type).toBe("audio/wav");
  expect(Buffer.from(await blob.arrayBuffer())).toEqual(
    wav(Buffer.from(pcm.buffer)),
  );
});

function setup() {
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { defaultView: window });
  let node, limit;
  const track = { stop: mock() };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const capture = mock(async () => stream);
  window.navigator = { mediaDevices: { getUserMedia: capture } };
  window.setTimeout = (callback, ms) => {
    expect(ms).toBe(20000);
    limit = callback;
  };
  window.clearTimeout = () => {
    limit = null;
  };
  window.AudioContext = class {
    sampleRate = 16000;
    audioWorklet = { addModule() {} };
    resume() {}
    createMediaStreamSource() {
      return { connect() {} };
    }
    async close() {}
  };
  window.AudioWorkletNode = class {
    port = { close() {} };
    connect() {
      node = this;
    }
  };
  const label = {};
  const button = { querySelector: () => label };
  const controls = {
    "#voiceButton": button,
    "#voiceStatus": {},
    "#voiceCancel": {},
    "#voiceTime": {},
  };
  const send = mock(async () => ({ text: "Open the editor." }));
  const voice = voiceRecorder(
    {
      ownerDocument: document,
      querySelector: (id) => controls[id],
      setAttribute() {},
      removeAttribute() {},
    },
    send,
  );
  voice.show("meeting");
  return {
    document,
    window,
    voice,
    button,
    capture,
    track,
    stream,
    send,
    label,
    status: controls["#voiceStatus"],
    cancel: controls["#voiceCancel"].onclick,
    push: (count = 128) =>
      node.port.onmessage({ data: new Float32Array(count) }),
    expire: () => limit(),
  };
}

test("a recording stops at the limit and only explicit Send submits once", async () => {
  const mic = setup();
  expect(mic.capture).not.toHaveBeenCalled();
  await mic.button.onclick();
  expect(mic.capture).toHaveBeenCalledWith({
    audio: {
      channelCount: 1,
      autoGainControl: false,
      noiseSuppression: false,
      echoCancellation: false,
    },
  });
  mic.push(320128);
  expect(mic.track.stop).toHaveBeenCalledTimes(1);
  expect(mic.send).not.toHaveBeenCalled();
  expect(mic.label.textContent).toBe("Send voice");
  const pending = mic.button.onclick();
  await mic.button.onclick();
  await pending;
  expect(mic.send).toHaveBeenCalledTimes(1);
  expect(mic.send.mock.calls[0][0]).toBe("meeting");
  expect(mic.send.mock.calls[0][1].size).toBe(640044);
  expect(mic.status.textContent).toBe("Folio heard “Open the editor.”");
  await mic.button.onclick();
  mic.push();
  mic.expire();
  mic.cancel();
  expect(mic.track.stop).toHaveBeenCalledTimes(2);
  expect(mic.send).toHaveBeenCalledTimes(1);
  expect(mic.label.textContent).toBe("Talk to Folio");
});

test("a no-action notice belongs only to the submitted recording", async () => {
  const mic = setup();
  mic.send.mockResolvedValueOnce({ id: "second", text: "Hello." });
  await mic.button.onclick();
  mic.push();
  await mic.button.onclick();
  mic.voice.show("meeting", "first");
  expect(mic.status.textContent).toBe("Folio heard “Hello.”");
  mic.voice.show("meeting", "second");
  mic.voice.show("meeting", "second");
  expect(mic.status.textContent).toBe(
    "Folio heard “Hello.” · No action identified.",
  );
  await mic.button.onclick();
  mic.push();
  mic.voice.show("meeting", "second");
  expect(mic.status.textContent).toBe("Recording…");
  mic.cancel();
});

test("cancel before permission, hidden tab and meeting change never upload audio", async () => {
  const mic = setup();
  const permission = Promise.withResolvers();
  const prompted = Promise.withResolvers();
  mic.capture.mockImplementationOnce(() => {
    prompted.resolve();
    return permission.promise;
  });
  const pending = mic.button.onclick();
  await prompted.promise;
  mic.cancel();
  permission.resolve(mic.stream);
  await pending;
  await mic.button.onclick();
  mic.document.hidden = true;
  mic.document.dispatchEvent(new Event("visibilitychange"));
  mic.document.hidden = false;
  await mic.button.onclick();
  mic.voice.show(null);
  expect(mic.track.stop).toHaveBeenCalledTimes(3);
  expect(mic.send).not.toHaveBeenCalled();
});

test("permission and upload errors allow another explicit recording", async () => {
  const mic = setup();
  mic.capture.mockRejectedValueOnce({ name: "NotAllowedError" });
  await mic.button.onclick();
  expect(mic.status.textContent).toContain("Allow microphone access");
  mic.send.mockRejectedValueOnce({ status: 422, message: "No clear speech." });
  await mic.button.onclick();
  mic.push();
  await mic.button.onclick();
  expect(mic.status.textContent).toBe("No clear speech.");
  expect(mic.send).toHaveBeenCalledTimes(1);
  await mic.button.onclick();
  mic.push();
  await mic.button.onclick();
  expect(mic.send).toHaveBeenCalledTimes(2);
  expect(mic.status.textContent).toContain("Folio heard");
});
