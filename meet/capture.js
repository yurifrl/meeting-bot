// Installed before Meet creates its peer connections. Only incoming tracks enter the mix.
(() => {
  if (window !== top || location.origin !== "https://meet.google.com") return;
  const tracks = new Map();
  let context,
    processor,
    requested = false,
    joined = false,
    lost = false;
  const chunks = [];
  let audible = false;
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
      if (!tracks.size) return;
      if (chunks.length >= 80) {
        lost = true;
        return;
      }
      const pcm = Int16Array.from(inputBuffer.getChannelData(0), (x) =>
        Math.max(-32768, Math.min(32767, Math.round(x * 32768))),
      );
      if (pcm.some((x) => Math.abs(x) > 32)) audible = true;
      chunks.push(btoa(String.fromCharCode(...new Uint8Array(pcm.buffer))));
    };
    processor.connect(context.destination);
    tracks.forEach((_, track) => attach(track));
  }
  window.folioPoll = (stop) => {
    const buttons = [
      ...document.querySelectorAll('button,[role="button"]'),
    ].filter((b) => b.getClientRects().length && !b.disabled);
    const find = (re) =>
      buttons.find((b) =>
        [b.innerText, b.ariaLabel, b.dataset.tooltip].some(
          (t) => t && re.test(t.trim()),
        ),
      );
    const leave = find(/^(leave call|sair da chamada|sair da ligação)/i);
    const ended =
      /you left the meeting|you.ve been removed|you can.t join this|request to join was denied|meeting has ended|você saiu da reunião|você não pode participar|reunião terminou/i.test(
        document.body.innerText,
      );
    if (lost) throw Error("Capture overflow");
    if (stop || ended || (joined && !leave)) {
      context?.close();
      return { state: "Disconnected", done: true, chunks: chunks.splice(0) };
    }
    // Meet can show the hang-up button while this prompt still blocks entry.
    const deny = find(
      /^(negar (?:o )?acesso ao microfone e à câmera|deny (?:access to )?(?:your )?(?:microphone|mic) and camera(?: access)?)$/i,
    );
    if (deny) {
      deny.click();
      return { state: "Joining with microphone and camera off" };
    }
    if (
      /ainda tentando participar|still trying to join/i.test(
        document.body.innerText,
      )
    )
      return { state: "Meet is still trying to join" };
    if (leave) {
      // The participant count includes the bot. An unavailable roster is
      // different from positive evidence that everyone else left.
      const people = find(/^(show everyone|people|mostrar todos|pessoas)/i);
      const count = /\b(\d+)\b/.exec(
        [
          people?.ariaLabel,
          people?.innerText,
          people?.parentElement?.innerText,
        ].join(" "),
      )?.[1];
      const alone =
        /you.re the only one here|you.re the only one in the call|só você está aqui|você é a única pessoa/i.test(
          document.body.innerText,
        );
      const liveAudio = [...tracks.keys()].some(
        (track) => track.readyState === "live" && !track.muted,
      );
      const otherParticipants = count
        ? Number(count) > 1
        : alone
          ? false
          : liveAudio || undefined;
      if (!context) start();
      if (context.state !== "running") context.resume();
      if (!liveAudio) {
        audible = false;
        if (!joined) chunks.length = 0;
        return {
          state: joined
            ? "Waiting for incoming audio"
            : "Checking Meet connection",
          otherParticipants,
          chunks: chunks.splice(0),
        };
      }
      joined = true;
      return {
        otherParticipants,
        state:
          context.state !== "running"
            ? "Enable audio in Chrome"
            : tracks.size && audible
              ? "Transcribing"
              : "Joined · waiting for audio",
        chunks: chunks.splice(0),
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
        /^(ask to join|join now|pedir para participar|participar agora|solicitar participação)$/i,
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
