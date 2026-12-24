import { test, expect } from "bun:test";
import { runInNewContext } from "node:vm";

const capture = await Bun.file(new URL("./capture.js", import.meta.url)).text();

test("Meet can show Leave while admission is blocked by the device prompt", () => {
  const window = {};
  const button = (innerText) => ({
    innerText,
    getClientRects: () => [{}],
    dataset: {},
  });
  const buttons = [button("Pedir para participar")];
  const document = {
    body: { innerText: "", append() {} },
    querySelectorAll: () => buttons,
    querySelector: () => null,
    createElement: () => ({ play() {} }),
  };
  let receive;
  class Peer {
    addEventListener(event, fn) {
      if (event === "track") receive = fn;
    }
  }
  class AudioContext {
    state = "running";
    createScriptProcessor() {
      return { connect() {} };
    }
    createMediaStreamSource() {
      return { connect() {} };
    }
  }
  runInNewContext(capture, {
    window,
    top: window,
    location: { origin: "https://meet.google.com" },
    document,
    RTCPeerConnection: Peer,
    AudioContext,
    MediaStream: class {},
  });
  new window.RTCPeerConnection();
  const track = {
    kind: "audio",
    readyState: "live",
    muted: true,
    addEventListener() {},
  };
  receive({ track });
  buttons[0].click = () => {
    document.body.innerText = "Ainda tentando participar...";
    buttons[0] = button("Sair da chamada");
    const deny = button("Negar o acesso ao microfone e à câmera");
    deny.click = () => buttons.pop();
    buttons.push(deny);
  };
  const poll = () => window.folioPoll(false).state;
  expect(poll()).toBe("Waiting for admission");
  expect(poll()).toBe("Joining with microphone and camera off");
  expect(poll()).toBe("Meet is still trying to join");
  document.body.innerText = "Detalhes da reunião";
  expect(poll()).toBe("Checking Meet connection");
  track.muted = false;
  expect(poll()).toBe("Joined · waiting for audio");
});
