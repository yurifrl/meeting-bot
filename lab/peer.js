const $ = (s) => document.querySelector(s);
const ws = new WebSocket(
  "ws://" + location.host + "/rtc?key=" + location.hash.slice(1),
);
const send = (o) => ws.send(JSON.stringify(o));
const log = (t) =>
  ($("pre").textContent = (t + "\n" + $("pre").textContent).slice(0, 1600));
onunhandledrejection = (e) => log(e.reason.message);
let role, mic, secret, source, screen, contextTimer, board;
const peers = new Map();
const canvas = $("canvas");
function attachBoard(dc) {
  board = dc;
  dc.binaryType = "arraybuffer";
  dc.onopen = () => {
    if (board === dc && role === "caller") $("#step").disabled = false;
  };
  dc.onclose = () => {
    if (board === dc) $("#step").disabled = true;
  };
  dc.onmessage = ({ data }) => {
    if (board !== dc) return;
    if (role === "caller") log("DeskDive · " + data);
    if (role === "desktop" && data instanceof ArrayBuffer && data.byteLength === 1)
      send({ step: true });
  };
}
function receiveAudio(track) {
  const playback = document.createElement("audio");
  playback.srcObject = new MediaStream([track]);
  playback.muted = true;
  document.body.append(playback);
  playback.play();
  const audio = new AudioContext({ sampleRate: 16000 });
  source = audio.createMediaStreamSource(new MediaStream([track]));
  // Keep the receive-only graph running without playing meeting audio twice.
  const node = audio.createScriptProcessor(4096, 1, 1);
  node.onaudioprocess = (e) => {
    const samples = e.inputBuffer.getChannelData(0);
    document.body.dataset.peak = Math.max(
      +document.body.dataset.peak || 0,
      ...samples,
    );
    const pcm = Int16Array.from(samples, (x) =>
      Math.max(-32768, Math.min(32767, x * 32767)),
    );
    if (ws.readyState === 1)
      send({ chunk: btoa(String.fromCharCode(...new Uint8Array(pcm.buffer))) });
  };
  source.connect(node);
  node.connect(audio.destination);
  track.onended = () => {
    playback.remove();
    node.disconnect();
    audio.close();
  };
  audio.resume();
}
async function connect(name, offer) {
  peers.get(name)?.close();
  const pc = new RTCPeerConnection({
    iceTransportPolicy: "relay",
    iceServers: [
      {
        urls: "turn:127.0.0.1:4790?transport=tcp",
        username: "call",
        credential: secret,
      },
    ],
  });
  peers.set(name, pc);
  pc.onconnectionstatechange = () => {
    $("#status").textContent = [...peers]
      .map(([n, p]) => n + " · " + p.connectionState)
      .join("   /   ");
  };
  pc.ontrack = ({ track }) => {
    if (track.kind === "video") $("video").srcObject = new MediaStream([track]);
    else receiveAudio(track);
  };
  if (role === "desktop")
    pc.ondatachannel = ({ channel }) => {
      if (channel.label === "board-step") attachBoard(channel);
    };
  if (!offer) {
    if (mic) pc.addTrack(mic);
    else pc.addTransceiver("audio", { direction: "sendonly" });
    if (name === "desktop") {
      attachBoard(pc.createDataChannel("board-step"));
      pc.addTransceiver("video", { direction: "recvonly" });
    }
  } else {
    await pc.setRemoteDescription(offer);
    if (role === "desktop") {
      screen = canvas.captureStream(5);
      screen.getVideoTracks()[0].contentHint = "detail";
      pc.addTrack(screen.getVideoTracks()[0], screen);
    }
  }
  await pc.setLocalDescription(
    offer ? await pc.createAnswer() : await pc.createOffer(),
  );
  if (pc.iceGatheringState !== "complete")
    await new Promise((resolve) => {
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === "complete") resolve();
      };
    });
  send({ signal: pc.localDescription, to: name });
}
ws.onmessage = async (e) => {
  const msg = JSON.parse(e.data);
  if (msg.role) {
    role = msg.role;
    secret = msg.secret;
    if (role !== "caller") {
      $("footer").hidden = true;
      $("#stage").hidden = true;
      $("header").hidden = true;
    }
    if (role === "desktop") canvas.hidden = false;
  }
  if (msg.leave) {
    peers.get(msg.leave)?.close();
    peers.delete(msg.leave);
    screen?.getTracks().forEach((t) => t.stop());
  }
  if (msg.join) await connect(msg.join);
  if (msg.signal?.type === "offer") await connect(msg.from, msg.signal);
  if (msg.signal?.type === "answer")
    await peers.get(msg.from).setRemoteDescription(msg.signal);
  if (msg.frame) {
    const img = new Image();
    img.src = "data:image/jpeg;base64," + msg.frame;
    await img.decode();
    canvas.getContext("2d").drawImage(img, 0, 0, 1280, 720);
    clearInterval(contextTimer);
    contextTimer = setInterval(
      () => canvas.getContext("2d").drawImage(img, 0, 0, 1280, 720),
      500,
    );
  }
  if (msg.result && board?.readyState === "open") board.send(msg.result.status);
};
ws.onclose = () => {
  $("#status").textContent = "Room closed";
  mic?.stop();
  for (const pc of peers.values()) pc.close();
};
$("#mic").onclick = async () => {
  if (mic) {
    mic.stop();
    mic = null;
  } else
    [mic] = (
      await navigator.mediaDevices.getUserMedia({
        audio: {
          autoGainControl: false,
          echoCancellation: false,
          noiseSuppression: false,
        },
      })
    ).getAudioTracks();
  await publish(mic);
  $("#mic").textContent = mic ? "Stop microphone" : "Start microphone";
};
async function publish(track) {
  for (const pc of peers.values())
    await pc
      .getTransceivers()
      .find((t) => t.receiver.track.kind === "audio")
      .sender.replaceTrack(track);
}
$("#step").onclick = () => {
  if (board?.readyState === "open") board.send(new Uint8Array(1));
};

window.diagnostics = async () => {
  const stats = [];
  for (const [name, pc] of peers) {
    for (const info of (await pc.getStats()).values())
      if (
        info.kind === "audio" &&
        ["outbound-rtp", "inbound-rtp", "media-source"].includes(info.type)
      )
        stats.push([
          name,
          info.type,
          info.bytesReceived || info.bytesSent,
          info.totalAudioEnergy,
        ]);
  }
  return [document.body.dataset.peak, stats];
};

const file = $("#clip");
file.onchange = async () => {
  if (!file.files.length) return;
  const ctx = new AudioContext();
  const clip = ctx.createBufferSource();
  clip.buffer = await ctx.decodeAudioData(await file.files[0].arrayBuffer());
  const stream = ctx.createMediaStreamDestination();
  clip.connect(stream);
  const track = stream.stream.getAudioTracks()[0];
  file.disabled = true;
  await publish(track);
  log("Publishing " + file.files[0].name + " over WebRTC");
  clip.onended = async () => {
    await publish(mic || null);
    track.stop();
    await ctx.close();
    file.disabled = false;
    file.value = "";
  };
  clip.start(ctx.currentTime + 0.4);
};

$("video").onplaying = () => { $("#waiting").hidden = true; };
$("#expand").onclick = () => $("#stage").requestFullscreen();
const report = () => {
  if (parent !== window)
    parent.postMessage({ height: document.body.scrollHeight }, location.origin);
};
new ResizeObserver(report).observe(document.body);
window.addEventListener("pagehide", () => {
  mic?.stop();
  ws.close();
});
