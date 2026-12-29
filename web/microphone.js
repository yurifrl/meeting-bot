// The node requests a mono mix. Leave its output silent to avoid mic playback.
class Microphone extends AudioWorkletProcessor {
  process([input]) {
    if (input[0]) this.port.postMessage(input[0]);
    return true;
  }
}

registerProcessor("folio-microphone", Microphone);
