// Installed before Meet creates its peer connections. Only incoming tracks enter the mix.
(() => {
  if (window !== top || location.origin !== "https://meet.google.com") return;
  const tracks = new Map();
  let context,
    processor,
    requested = false,
    joined = false,
    done = false,
    lost = false;
  const frames = [];
  function drain() {
    const audio = { chunks: frames.map((frame) => frame.data) };
    if (lost) audio.audioGap = true;
    frames.length = 0;
    lost = false;
    return audio;
  }
  let missingSince;
  // Meet includes our own presentation in its People count.
  window.folioPresenting = (find) =>
    !!find(
      /^(you['’]re presenting|you are presenting|você está apresentando|stop presenting|stop sharing|parar de apresentar|parar de compartilhar)/i,
    );
  function attach(track) {
    if (!context || tracks.get(track) || track.readyState === "ended") return;
    const source = context.createMediaStreamSource(new MediaStream([track]));
    const playback = document.createElement("audio");
    playback.muted = true;
    playback.srcObject = new MediaStream([track]);
    document.body.append(playback);
    playback.play();
    source.connect(processor);
    tracks.set(track, () => {
      source.disconnect();
      playback.remove();
      playback.srcObject = null;
    });
  }
  const Peer = new Proxy(RTCPeerConnection, {
    construct(target, args) {
      const pc = new target(...args);
      pc.addEventListener("track", ({ track }) => {
        if (track.kind !== "audio" || tracks.has(track)) return;
        tracks.set(track, null);
        attach(track);
        function remove() {
          tracks.get(track)?.();
          tracks.delete(track);
        }
        track.addEventListener("ended", remove);
        pc.addEventListener("connectionstatechange", () => {
          if (pc.connectionState === "closed") remove();
        });
      });
      return pc;
    },
  });
  window.RTCPeerConnection = window.webkitRTCPeerConnection = Peer;

  function start() {
    context = new AudioContext({ sampleRate: 16000 });
    processor = context.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = ({ inputBuffer }) => {
      if (!joined || !tracks.size) return;
      // Keep the newest 20.48 seconds if the Listener misses a poll.
      if (frames.length >= 80) {
        frames.shift();
        lost = true;
      }
      const pcm = Int16Array.from(inputBuffer.getChannelData(0), (x) =>
        Math.max(-32768, Math.min(32767, Math.round(x * 32768))),
      );
      frames.push({
        audible: pcm.some((x) => Math.abs(x) > 32),
        data: btoa(String.fromCharCode(...new Uint8Array(pcm.buffer))),
      });
    };
    processor.connect(context.destination);
    tracks.forEach((_, track) => attach(track));
  }
  window.folioPoll = (stop) => {
    if (done) return { state: "Disconnected", done: true, chunks: [] };
    const visible = (node) =>
      node.getClientRects().length && !node.closest("[data-message-id]");
    const buttons = [
      ...document.querySelectorAll('button,[role="button"]'),
    ].filter((b) => visible(b) && !b.disabled);
    const labels = (button) =>
      [
        button.innerText,
        button.ariaLabel,
        button.dataset.tooltip,
        ...(button.getAttribute("aria-labelledby")?.split(/\s+/) ?? []).map(
          (id) => document.getElementById(id)?.textContent,
        ),
      ].filter(Boolean);
    const find = (re) =>
      buttons.find((b) => labels(b).some((t) => re.test(t.trim())));
    const leave = find(/^(leave call|sair da chamada|sair da ligação)$/i);
    // Once messages are visible, page text includes arbitrary participant input.
    const prejoin =
      joined || document.querySelector("[data-message-id]")
        ? ""
        : document.body.innerText;
    const ended =
      /you left the meeting|you.ve been removed|you can.t join this|request to join was denied|meeting has ended|você saiu da reunião|você não pode participar|reunião terminou/i.test(
        prejoin,
      );
    if (joined && !leave && !stop) {
      missingSince ??= Date.now();
      if (Date.now() - missingSince < 5000)
        return { state: "Checking Meet connection", ...drain() };
    } else missingSince = undefined;
    if (stop || ended || (joined && !leave)) {
      done = true;
      context?.close();
      if (stop && joined) leave?.click();
      return { state: "Disconnected", done: true, ...drain() };
    }
    // Meet can show the hang-up button while this prompt still blocks entry.
    const deny = find(
      /^(negar (?:o )?acesso ao microfone e à câmera|deny (?:access to )?(?:your )?(?:microphone|mic) and camera(?: access)?)$/i,
    );
    if (deny) {
      deny.click();
      return { state: "Joining with microphone and camera off" };
    }
    if (/ainda tentando participar|still trying to join/i.test(prejoin))
      return { state: "Meet is still trying to join" };
    // Meet's waiting room can already show Leave, Chat and a self tile.
    if (
      /aguarde até que um organizador da reunião adicione você à chamada/i.test(
        prejoin,
      ) ||
      /wait (?:until|for) (?:a |the )?(?:meeting )?host (?:to )?(?:lets? you in|(?:adds?|brings?) you (?:in)?to the call)/i.test(
        prejoin,
      )
    ) {
      return { state: "Waiting for admission" };
    }
    if (leave) {
      // Meet counts our own presentation as another participant.
      const people = find(/^(show everyone|people|mostrar todos|pessoas)\b/i);
      const count =
        people &&
        Number(
          labels(people)
            .map((text) => /(?:^|[\s(])(\d+)\)?$/.exec(text.trim())?.[1])
            .find(Boolean),
        );
      const presenting = window.folioPresenting(find);
      const self = presenting ? 2 : 1;
      const known = Number.isSafeInteger(count) && count >= self;
      const otherParticipants = known ? count > self : undefined;
      const inCall =
        known &&
        find(
          /^(chat com todos|chat with everyone|in-call messages|detalhes da reunião|meeting details)$/i,
        ) &&
        [...document.querySelectorAll("[data-participant-id]")].some(visible);
      const liveAudio = [...tracks.keys()].some(
        (track) => track.readyState === "live" && !track.muted,
      );
      if (!context) start();
      if (context.state !== "running") context.resume();
      if (!liveAudio && !inCall) {
        return {
          state: joined
            ? "Waiting for incoming audio"
            : "Checking Meet connection",
          otherParticipants: joined ? otherParticipants : undefined,
          ...drain(),
        };
      }
      joined = true;
      // Keep the level local to this batch. A single tone can otherwise
      // make a silent WebRTC track report speech for the rest of the call.
      const hasAudio = liveAudio && frames.some((frame) => frame.audible);
      return {
        otherParticipants,
        state:
          context.state !== "running"
            ? "Enable audio in Chrome"
            : hasAudio
              ? "Transcribing"
              : "Joined · waiting for audio",
        ...drain(),
      };
    }
    if (!requested) {
      const dismiss = find(
        /^(continue without (microphone|audio)|use without (microphone|audio)|continuar sem (microfone|áudio)|got it|entendi)/i,
      );
      if (dismiss) {
        dismiss.click();
        return { state: "Preparing" };
      }
      const name = document.querySelector(
        'input[placeholder="Your name" i],input[aria-label="Your name" i],input[placeholder="Seu nome" i],input[aria-label="Seu nome" i]',
      );
      if (name?.getClientRects().length || find(/^(sign in|fazer login)$/i))
        return { authFailed: true };
      const join = find(
        /^(ask to join|join now|pedir para participar|participar agora|solicitar participação|mudar sem usar o microfone e a câmera|switch without (?:using )?(?:the )?(?:microphone|mic) and camera)$/i,
      );
      if (join) {
        requested = true;
        join.click();
      }
    }
    return {
      state: requested ? "Waiting for admission" : "Waiting for Meet controls",
    };
  };
})();
