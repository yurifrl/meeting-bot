import { test, expect } from "bun:test";
import { runInNewContext } from "node:vm";

const capture = await Bun.file(new URL("./capture.js", import.meta.url)).text();

function button(ariaLabel, innerText = "") {
  return {
    ariaLabel,
    innerText,
    getClientRects: () => [{}],
    getAttribute: () => null,
    closest: () => null,
    dataset: {},
    clicks: 0,
    click() {
      this.clicks++;
    },
  };
}

function room() {
  const window = {};
  const leave = button("Sair da chamada");
  const chat = button("Chat com todos");
  const people = button(null, "2");
  people.getAttribute = (name) =>
    name === "aria-labelledby" ? "icon roster" : null;
  const buttons = [leave, chat, people];
  const tiles = [button(), button()];
  const document = {
    body: { innerText: "", append() {} },
    getElementById: (id) =>
      id === "roster" ? { textContent: "Pessoas" } : null,
    querySelectorAll: (selector) =>
      selector === "[data-participant-id]" ? tiles : buttons,
    querySelector: (selector) =>
      selector === "[data-message-id]" ? document.message : null,
    createElement: () => ({ play() {} }),
  };
  let receive, processor;
  class Peer {
    addEventListener(event, fn) {
      if (event === "track") receive = fn;
    }
  }
  class AudioContext {
    state = "running";
    createScriptProcessor() {
      return (processor = { connect() {} });
    }
    createMediaStreamSource() {
      return { connect() {} };
    }
    close() {
      this.state = "closed";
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
    btoa,
  });
  new window.RTCPeerConnection();
  const track = {
    kind: "audio",
    readyState: "live",
    muted: true,
    addEventListener() {},
  };
  receive({ track });
  const samples = (value) =>
    processor.onaudioprocess({
      inputBuffer: { getChannelData: () => new Float32Array(4096).fill(value) },
    });
  return {
    buttons,
    chat,
    people,
    leave,
    tiles,
    document,
    track,
    samples,
    poll: window.folioPoll,
  };
}

test("a reconnect can switch devices only with mic and camera off", () => {
  const { buttons, poll } = room();
  const join = button("Mudar sem usar o microfone e a câmera");
  const other = button("Mudar para cá");
  buttons.splice(0, buttons.length, other, join);
  expect(poll().state).toBe("Waiting for admission");
  expect(poll().state).toBe("Waiting for admission");
  expect(join.clicks).toBe(1);
  expect(other.clicks).toBe(0);
});

test("Meet can show Leave while admission is blocked by the device prompt", () => {
  const { buttons, document, track, poll } = room();
  const controls = buttons.splice(0);
  const request = button("Pedir para participar");
  buttons.push(request);
  request.click = () => {
    document.body.innerText = "Ainda tentando participar...";
    const deny = button("Negar o acesso ao microfone e à câmera");
    deny.click = () => buttons.pop();
    buttons.splice(0, 1, ...controls, deny);
  };
  expect(poll().state).toBe("Waiting for admission");
  expect(poll().state).toBe("Joining with microphone and camera off");
  expect(poll().state).toBe("Meet is still trying to join");
  document.body.innerText = "Detalhes da reunião";
  buttons.splice(1);
  expect(poll().state).toBe("Checking Meet connection");
  track.muted = false;
  expect(poll().state).toBe("Joined · waiting for audio");
});

test("the organizer lobby stays pending even with Leave, Chat and a self tile", () => {
  const { document, people, tiles, track, poll } = room();
  tiles.length = 1;
  people.innerText = "";
  document.body.innerText =
    "Aguarde até que um organizador da reunião adicione você à chamada";
  expect(poll()).toEqual({ state: "Waiting for admission" });
  track.muted = false;
  document.body.innerText = "Wait for a meeting host to let you in";
  expect(poll()).toEqual({ state: "Waiting for admission" });
  document.body.innerText = "";
  people.innerText = "1";
  expect(poll().state).toBe("Joined · waiting for audio");
});

test("muted admission needs Leave, Chat or Details, a valid roster and a visible tile", () => {
  const { chat, leave, people, tiles, poll } = room();
  leave.disabled = true;
  expect(poll().state).toBe("Waiting for Meet controls");
  leave.disabled = false;
  chat.disabled = true;
  expect(poll().state).toBe("Checking Meet connection");
  chat.disabled = false;
  chat.ariaLabel = "Meeting details";
  people.innerText = "0";
  expect(poll().state).toBe("Checking Meet connection");
  people.innerText = "2";
  tiles.length = 0;
  expect(poll().state).toBe("Checking Meet connection");
  tiles.push(button());
  expect(poll().state).toBe("Joined · waiting for audio");
});

test("Portuguese roster excludes Folio's presentation and keeps the other attendee", () => {
  const { buttons, people, tiles, poll } = room();
  const admitted = poll();
  expect(admitted.state).toBe("Joined · waiting for audio");
  expect(admitted.otherParticipants).toBe(true);
  buttons.push(button("Você está apresentando"));
  tiles.push(button());
  people.innerText = "3";
  expect(poll().otherParticipants).toBe(true);
  tiles.pop();
  people.innerText = "2";
  expect(poll().otherParticipants).toBe(false);
  buttons.at(-1).ariaLabel = "Stop presenting";
  expect(poll().otherParticipants).toBe(false);
  people.innerText = "1";
  expect(poll().otherParticipants).toBeUndefined();
  buttons.pop();
  tiles.pop();
  expect(poll().otherParticipants).toBe(false);
});

test("chat messages cannot simulate denial, pending admission, departure or an empty roster", () => {
  const { document, people, poll, track } = room();
  document.message = {};
  document.body.innerText =
    "Meeting has ended. Ainda tentando participar. Só você está aqui.";
  expect(poll().state).toBe("Joined · waiting for audio");
  people.innerText = "";
  expect(poll().otherParticipants).toBeUndefined();
  track.muted = false;
  expect(poll().otherParticipants).toBeUndefined();
});

test("an actual prejoin denial still ends capture without clicking Leave", () => {
  const { document, leave, poll } = room();
  document.body.innerText = "Request to join was denied";
  expect(poll().done).toBe(true);
  expect(poll(true).done).toBe(true);
  expect(leave.clicks).toBe(0);
});

test("a delayed poll keeps the latest audio in order and signals one gap", () => {
  const { track, samples, poll } = room();
  track.muted = false;
  poll();
  for (let i = 1; i <= 82; i++) samples(i / 128);
  const delayed = poll();
  expect(delayed.state).toBe("Transcribing");
  expect(delayed.audioGap).toBe(true);
  expect(delayed.chunks).toHaveLength(80);
  for (const [i, chunk] of delayed.chunks.entries())
    expect(Buffer.from(chunk, "base64").readInt16LE()).toBe((i + 3) * 256);
  samples(0);
  const quiet = poll();
  expect(quiet.audioGap).toBeUndefined();
  expect(quiet.chunks).toHaveLength(1);
  expect(quiet.state).toBe("Joined · waiting for audio");
  samples(0.25);
  expect(poll().state).toBe("Transcribing");
});

for (const stop of [false, true])
  test(`a gap drains once when ${stop ? "leaving" : "controls disappear"}`, () => {
    const { leave, track, samples, poll } = room();
    track.muted = false;
    poll();
    for (let i = 0; i < 81; i++) samples(0.25);
    leave.disabled = !stop;
    const last = poll(stop);
    expect(last.state).toBe(stop ? "Disconnected" : "Checking Meet connection");
    expect(last.audioGap).toBe(true);
    expect(last.chunks).toHaveLength(80);
    leave.disabled = false;
    const next = poll();
    expect(next.audioGap).toBeUndefined();
    expect(next.chunks).toHaveLength(0);
  });

test("prejoin audio can neither spill into the call nor report a gap", () => {
  const { chat, track, samples, poll } = room();
  chat.disabled = true;
  expect(poll().state).toBe("Checking Meet connection");
  for (let i = 0; i < 81; i++) samples(0.25);
  chat.disabled = false;
  track.muted = false;
  const joined = poll();
  expect(joined.state).toBe("Joined · waiting for audio");
  expect(joined.audioGap).toBeUndefined();
  expect(joined.chunks).toHaveLength(0);
});

test("stop leaves just this participant once and drains silent and audible PCM", () => {
  const { buttons, leave, track, samples, poll } = room();
  const end = button("Sair da chamada e encerrar para todos");
  buttons.unshift(end);
  track.muted = false;
  poll();
  samples(0);
  const silent = poll();
  expect(silent.state).toBe("Joined · waiting for audio");
  expect(Buffer.from(silent.chunks[0], "base64")).toEqual(Buffer.alloc(8192));
  samples(0.25);
  expect(poll().state).toBe("Transcribing");
  samples(0);
  expect(poll().state).toBe("Joined · waiting for audio");
  samples(0.5);
  const last = poll(true);
  expect(last.done).toBe(true);
  expect(last.chunks).toHaveLength(1);
  expect(Buffer.from(last.chunks[0], "base64").readInt16LE()).toBe(16384);
  expect(poll(true).chunks).toHaveLength(0);
  expect(poll().done).toBe(true);
  expect(leave.clicks).toBe(1);
  expect(end.clicks).toBe(0);
});
