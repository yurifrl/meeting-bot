const $ = (s) => document.querySelector(s);
const ws = new WebSocket(
  "ws://" + location.host + "/rtc?key=" + location.hash.slice(1),
);
const send = (o) => ws.send(JSON.stringify(o));
const log = (t) =>
  ($("pre").textContent = (t + "\n" + $("pre").textContent).slice(0, 1600));
onunhandledrejection = (e) => log(e.reason.message);
let role, mic, secret, source, screen, contextTimer, meeting;
const peers = new Map();
const channels = new Map();
const canvas = $("canvas");
function attachData(name, dc) {
  channels.set(name, dc);
  dc.onopen = () => {
    log(name + " chat connected");
    if (name === "desktop") $("#step").disabled = false;
  };
  dc.onclose = () => {
    if (name === "desktop" && channels.get(name) === dc)
      $("#step").disabled = true;
  };
  dc.onmessage = (e) => {
    log(name + " · " + e.data);
    if (role === "scribe" && e.data !== "/step") {
      if (e.data === "/ping") dc.send("pong");
      else send({ chat: e.data });
    }
    if (role === "desktop" && e.data === "/step") send({ step: true });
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
  pc.ondatachannel = (e) => attachData(name, e.channel);
  if (!offer) {
    attachData(name, pc.createDataChannel("chat"));
    if (mic) pc.addTrack(mic);
    else pc.addTransceiver("audio", { direction: "sendonly" });
    if (name === "desktop")
      pc.addTransceiver("video", { direction: "recvonly" });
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
    meeting = msg.id;
    if (role !== "caller") {
      $("footer").hidden = true;
      $("#stage").hidden = true;
      $("header").hidden = true;
    }
    if (role === "desktop") canvas.hidden = false;
  }
  if (msg.reply && channels.get("caller")?.readyState === "open")
    channels.get("caller").send(msg.reply);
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
  if (msg.result)
    channels.get("caller")?.send("DeskDive · " + msg.result.status);
};
ws.onclose = () => {
  $("#status").textContent = "Room closed";
  release();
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
function chat(text) {
  if (![...channels.values()].some((ch) => ch.readyState === "open"))
    return log("No connected peers");
  for (const ch of channels.values())
    if (ch.readyState === "open") ch.send(text);
  log("You · " + text);
}
$("form").onsubmit = (e) => {
  e.preventDefault();
  chat($("#chat").value);
  $("#chat").value = "";
};
$("#step").onclick = () => chat("/step");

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

let viewer;
const take = $("#take");
$("video").onplaying = () => {
  $("#waiting").hidden = true;
  take.disabled = false;
};
$("#expand").onclick = () => $("#stage").requestFullscreen();
function release() {
  const old = viewer;
  viewer = null;
  old?.disconnect();
  $("#control").hidden = true;
  take.textContent = "Take control";
}
take.onclick = async () => {
  if (viewer) return release();
  take.disabled = true;
  try {
    const res = await fetch("/" + meeting + "/control", {
      method: "POST",
      headers: { "X-Studio": "1" },
      body: "{}",
    });
    if (!res.ok) throw Error("Desktop is not ready");
    const { port, password } = await res.json();
    const { default: RFB } = await import("/vnc.js");
    const area = $("#control");
    area.hidden = false;
    area.replaceChildren();
    const active = new RFB(area, "ws://127.0.0.1:" + port + "/websockify", {
      credentials: { password },
      shared: true,
    });
    viewer = active;
    viewer.scaleViewport = true;
    viewer.clipViewport = false;
    active.addEventListener("connect", () => {
      take.textContent = "Release control";
      log("Keyboard and pointer connected");
    });
    active.addEventListener("disconnect", () => {
      if (viewer === active) {
        release();
        log("Desktop control disconnected");
      }
    });
    active.addEventListener("securityfailure", () =>
      log("Desktop authentication failed"),
    );
  } catch (e) {
    release();
    log(e.message);
  } finally {
    take.disabled = false;
  }
};
const report = () => {
  if (parent !== window)
    parent.postMessage({ height: document.body.scrollHeight }, location.origin);
};
new ResizeObserver(report).observe(document.body);
window.addEventListener("pagehide", () => {
  release();
  mic?.stop();
  ws.close();
});
