import { isIPv4 } from "node:net";

const role = "folio-desktop";
const port = 8080;
const prefix = "folio-";
const idleMs = 90_000;
const presentationGraceMs = 45_000;
const maxPasteBytes = 16384;
const nameFor = (id) => prefix + id;

export function desktopPod(id, image, key) {
  const runtime = { name: "XDG_RUNTIME_DIR", value: "/tmp/folio/runtime" };
  const affinity = process.env.FOLIO_DESKTOP_AFFINITY;
  const common = {
    image,
    imagePullPolicy: "IfNotPresent",
    volumeMounts: [{ name: "runtime", mountPath: "/tmp/folio" }],
    securityContext: {
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
    },
    resources: {
      requests: { cpu: "100m", memory: "192Mi" },
      limits: { cpu: "1", memory: "768Mi" },
    },
    startupProbe: {
      tcpSocket: { port },
      periodSeconds: 2,
      failureThreshold: 30,
    },
  };
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: nameFor(id),
      labels: { app: role, meeting: id },
      annotations: { "kubectl.kubernetes.io/default-container": "desktop" },
    },
    spec: {
      ...(affinity && { affinity: JSON.parse(affinity) }),
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      restartPolicy: "Never",
      activeDeadlineSeconds: 43200,
      terminationGracePeriodSeconds: 5,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      volumes: [
        { name: "runtime", emptyDir: { medium: "Memory", sizeLimit: "16Mi" } },
      ],
      containers: [
        {
          ...common,
          name: "gateway",
          // Freefall, speech recognition and the presentation share this container.
          resources: {
            requests: { cpu: "500m", memory: "512Mi" },
            limits: { cpu: "2", memory: "1536Mi" },
          },
          args: ["/opt/folio/start-gateway.sh", "--external"],
          env: [
            { name: "FOLIO_DESKTOP_KEY", value: key },
            runtime,
            {
              name: "FREEFALL_PROVIDER",
              value:
                process.env.FREEFALL_PROVIDER ||
                "openrouter:openai/gpt-4.1-mini",
            },
            {
              name: "FREEFALL_API_KEY",
              valueFrom: {
                secretKeyRef: {
                  name: process.env.FREEFALL_SECRET || "folio-freefall",
                  key: process.env.FREEFALL_KEY || "OPENROUTER_API_KEY",
                  optional: true,
                },
              },
            },
          ],
          ports: [{ name: "stream", containerPort: port }],
          readinessProbe: { tcpSocket: { port }, periodSeconds: 2 },
          // The gateway can listen before Sway can produce a frame.
          livenessProbe: { tcpSocket: { port }, periodSeconds: 5 },
        },
        {
          ...common,
          name: "desktop",
          args: ["bash", "/opt/folio/boot.sh", "--desktop-only"],
          env: [runtime],
          livenessProbe: { tcpSocket: { port }, periodSeconds: 5 },
        },
      ],
    },
  };
}

export function kubernetesPods(namespace) {
  const dir = "/var/run/secrets/kubernetes.io/serviceaccount/";
  const url =
    "https://kubernetes.default.svc/api/v1/namespaces/" + namespace + "/pods";
  const ca = Bun.file(dir + "ca.crt").text();
  async function request(path, method = "GET", body) {
    const token = await Bun.file(dir + "token").text();
    const response = await fetch(url + path, {
      method,
      tls: { ca: await ca },
      redirect: "error",
      headers: {
        Authorization: "Bearer " + token.trim(),
        "Content-Type": "application/json",
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (
      (method === "DELETE" && response.status === 404) ||
      (method === "POST" && response.status === 409)
    )
      return;
    if (!response.ok)
      throw Error(
        "Kubernetes desktop " + method + " returned " + response.status,
      );
    return response.json();
  }
  return {
    list: async () => (await request("?labelSelector=app%3D" + role)).items,
    create: (pod) => request("", "POST", pod),
    remove: (pod) =>
      request("/" + pod.metadata.name, "DELETE", {
        preconditions: { uid: pod.metadata.uid },
      }),
  };
}

function available(entry, presentation = false) {
  return (
    entry?.ip &&
    entry.state === "ready" &&
    (presentation ? !entry.presenter : entry.clients.size < 2)
  );
}

function openStream(entry, path) {
  const upstream = new WebSocket("ws://" + entry.ip + ":" + port + path, {
    headers: { Authorization: "Bearer " + entry.key },
  });
  upstream.binaryType = "arraybuffer";
  return upstream;
}

async function gateway(entry, path, body, signal) {
  const ip = entry.ip;
  if (!ip) throw Error("Desktop unavailable");
  const audio = path === "speech";
  const timeout = AbortSignal.timeout(
    { events: 25000, tasks: 130000, handoff: 21000, speech: 15000 }[path] ??
      6500,
  );
  const response = await fetch("http://" + ip + ":" + port + "/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + entry.key,
      "Content-Type": audio ? "audio/wav" : "application/json",
      ...(audio && {
        "X-Folio-Revision": String(body.revision),
        "X-Folio-Source": body.source === "speech" ? "meet" : "admin_voice",
      }),
    },
    body: audio ? body.wav : body && JSON.stringify(body),
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok || entry.ip !== ip) throw Error("Desktop unavailable");
  return response.json();
}

export function desktopPool(
  pods,
  image,
  connection,
  now = Date.now,
  request = gateway,
) {
  const desired = new Map();
  const switchedOff = new Set();
  // A decision can predate even the first pod. Carry the same authority
  // into that pod so that a switch or disconnect revokes the older reply.
  const beforeStart = new Map();
  function turn(id, lifetime) {
    const entry = desired.get(id);
    if (entry) return entry.turn.signal;
    if (!lifetime || lifetime.aborted) return;
    if (!beforeStart.has(id)) {
      const pending = new AbortController();
      beforeStart.set(id, pending);
      lifetime.addEventListener(
        "abort",
        () => {
          if (beforeStart.get(id) === pending) beforeStart.delete(id);
        },
        { once: true },
      );
    }
    return beforeStart.get(id).signal;
  }
  let running;
  function revoke(entry, reason) {
    const old = entry.turn;
    entry.turn = new AbortController();
    entry.agent = undefined;
    entry.aiError = undefined;
    old.abort(reason);
  }
  function clearGrace(entry) {
    clearTimeout(entry.grace);
    entry.grace = undefined;
  }
  function closeClients(entry) {
    for (const client of entry.clients)
      client.close(1000, "Desktop unavailable");
    entry.clients.clear();
  }
  function expire(entry) {
    clearGrace(entry);
    revoke(entry, "lost");
    entry.ip = null;
    entry.presenter?.close();
    closeClients(entry);
  }
  function idle(id, entry) {
    // Moving the Listener briefly disconnects it from both calls.
    if (entry.releaseMove) return false;
    const call = entry.meet && connection(id);
    // An admin can explicitly start a desktop after the Listener has left.
    // Only a desktop that actually served a call should expire on disconnect.
    if (call?.active) entry.inCall = true;
    if (call?.active && call.otherParticipants === false) {
      entry.emptySince ??= now();
      return now() - entry.emptySince >= idleMs;
    }
    entry.emptySince = null;
    // An unreadable roster is not evidence that the room is empty.
    if (call?.active) return false;
    if (entry.inCall && call?.state === "Disconnected" && !call.errors?.meet)
      return true;
    return now() - entry.seen >= idleMs;
  }
  // A lease is tied to a single pod, network endpoint and gateway revision.
  // Invalidating it also cancels requests already in flight.
  function lease(entry, revision) {
    const { signal } = entry.turn;
    async function send(path, body, session) {
      const cancel = AbortSignal.any([signal, session]);
      cancel.throwIfAborted();
      const result = await request(entry, path, { ...body, revision }, cancel);
      cancel.throwIfAborted();
      if (path === "events" && result.tool) {
        const current = await request(entry, "freefall", undefined, cancel);
        cancel.throwIfAborted();
        if (!current.enabled || current.revision !== revision) {
          revoke(entry, "changed");
          throw Error("Desktop changed");
        }
      }
      return result;
    }
    return {
      signal,
      revision,
      transcribe: (wav, session, source = "speech") =>
        send("speech", { wav, source }, session),
      decide: (event, session) => send("events", event, session),
      execute: (work, session) => send("tasks", work, session),
    };
  }
  async function refresh(entry) {
    const { signal } = entry.turn;
    try {
      if (entry.state !== "ready") {
        const { display } = await request(entry, "display", {}, signal);
        if (signal.aborted) return;
        entry.state = ["starting", "ready", "error"].includes(display)
          ? display
          : "checking";
      }
      if (!entry.meet || entry.state !== "ready") return;
      const status = await request(entry, "freefall", undefined, signal);
      if (signal.aborted) return;
      const { enabled, configured, revision } = status;
      if (!enabled || !configured || !Number.isSafeInteger(revision)) {
        if (entry.agent) revoke(entry, "changed");
        entry.aiError = enabled === false ? "off" : "unconfigured";
        return;
      }
      if (entry.agent?.revision === revision) return;
      if (entry.agent) revoke(entry, "changed");
      entry.aiError = undefined;
      const current = entry.turn.signal;
      const result = await request(entry, "handoff", { revision }, current);
      if (current.aborted) return;
      if (result.ready === true) entry.agent = lease(entry, revision);
      else entry.aiError = result.status || "error";
    } catch {
      if (signal.aborted) return;
      // A failed Freefall status check revokes pending work. It says
      // nothing about the separate, already authenticated video stream.
      if (entry.agent) revoke(entry, "checking");
      if (entry.state === "ready") entry.aiError = "error";
      else entry.state = "checking";
    }
  }
  async function sync() {
    // A slow Kubernetes API must not keep an empty meeting accessible.
    for (const [id, entry] of desired) {
      if (!idle(id, entry)) continue;
      expire(entry);
      desired.delete(id);
    }
    // Retry a slow list once. A second timeout revokes automation and admin
    // access but doesn't prove that the existing presentation was lost.
    let list;
    try {
      list = await pods.list();
    } catch (error) {
      if (error.name !== "TimeoutError") throw error;
      try {
        list = await pods.list();
      } catch (retry) {
        if (retry.name !== "TimeoutError") throw retry;
        console.error("Desktop pod list timed out twice");
        for (const entry of desired.values()) {
          // A waiting Meet has no endpoint or lease to revoke. Keep its
          // original request and deadline until we can observe the pod.
          if (entry.meet && !entry.connected) continue;
          entry.state = "checking";
          if (!entry.meet || !entry.presenter?.received) expire(entry);
          else if (!entry.grace) {
            // Retain only the existing stream. Repeated timeouts must never
            // extend its deadline, even if the next API request hangs.
            revoke(entry, "checking");
            closeClients(entry);
            entry.grace = setTimeout(() => expire(entry), presentationGraceMs);
            entry.grace.unref();
          }
        }
        return;
      }
    }
    const existing = new Set();
    const checks = [];
    for (const pod of list) {
      const { labels, name, uid, deletionTimestamp } = pod.metadata;
      const id = labels?.meeting;
      if (labels?.app !== role || !id || name !== nameFor(id)) continue;
      existing.add(id);
      const entry = desired.get(id);
      const key = pod.spec?.containers?.[0]?.env?.find(
        (v) => v.name === "FOLIO_DESKTOP_KEY",
      )?.value;
      if (!entry || entry.key !== key || (entry.uid && entry.uid !== uid)) {
        if (entry) {
          expire(entry);
          entry.state = "starting";
        }
        if (!deletionTimestamp) await pods.remove(pod);
        continue;
      }
      const exited = pod.status?.containerStatuses?.find(
        (c) => c.state?.terminated,
      );
      if (
        deletionTimestamp ||
        ["Succeeded", "Failed"].includes(pod.status?.phase) ||
        exited
      ) {
        console.warn(
          "Desktop pod ended",
          uid,
          pod.status?.phase,
          exited?.name,
          exited?.state.terminated.reason,
          exited?.state.terminated.exitCode,
        );
        expire(entry);
        desired.delete(id);
        if (!deletionTimestamp) await pods.remove(pod);
        continue;
      }
      const ready = pod.status?.conditions?.some(
        (c) => c.type === "Ready" && c.status === "True",
      );
      const ip = pod.status?.podIP;
      const next = ready && isIPv4(ip) ? ip : null;
      if (entry.ip && entry.ip !== next) {
        expire(entry);
        entry.state = "starting";
        continue;
      }
      entry.ip = next;
      if (entry.ip) {
        clearGrace(entry);
        entry.uid = uid;
        entry.connected = true;
        checks.push(refresh(entry));
      } else
        entry.state =
          pod.status?.containerStatuses?.[0]?.state?.waiting?.reason ||
          "starting";
    }
    for (const [id, entry] of desired) {
      if (existing.has(id)) continue;
      if (entry.connected) {
        console.warn("Desktop pod disappeared", entry.uid);
        expire(entry);
        desired.delete(id);
        continue;
      }
      entry.state = "starting";
      try {
        const pod = desktopPod(id, image, entry.key);
        if (switchedOff.has(id))
          pod.spec.containers[0].env.push({
            name: "FOLIO_FREEFALL_OFF",
            value: "1",
          });
        await pods.create(pod);
      } catch {
        // A per-pod rejection (quota, admission) must leave other rooms live.
        entry.state = "error";
        console.error("Desktop pod creation failed");
      }
    }
    await Promise.all(checks);
  }
  function reconcile() {
    if (!running)
      running = sync()
        .catch((e) => {
          console.error("Desktop reconciliation failed", e.message);
          for (const entry of desired.values()) {
            expire(entry);
            entry.state = "checking";
          }
        })
        .finally(() => {
          running = null;
        });
    return running;
  }
  function start(id, meet) {
    if (!desired.has(id)) {
      desired.set(id, {
        meet,
        turn: beforeStart.get(id) ?? new AbortController(),
        inCall: false,
        key: crypto.randomUUID(),
        setFreefall(enabled) {
          if (desired.get(id) !== this) return;
          if (enabled === !switchedOff.has(id)) return;
          if (enabled) switchedOff.delete(id);
          else switchedOff.add(id);
          revoke(this, "changed");
        },
        clients: new Set(),
        seen: now(),
        state: "starting",
      });
      beforeStart.delete(id);
    }
    return reconcile();
  }
  return {
    reconcile,
    start,
    holdForMove(id) {
      const entry = desired.get(id);
      if (!entry) return () => {};
      function release(moved) {
        if (entry.releaseMove !== release) return;
        entry.releaseMove = undefined;
        if (!moved || desired.get(id) !== entry) return;
        // Keep the pod and its viewers, but track only the new room's roster.
        entry.meet = true;
        entry.inCall = !!connection(id)?.active;
        entry.emptySince = null;
        entry.seen = now();
      }
      entry.releaseMove = release;
      return release;
    },
    stop(id) {
      switchedOff.delete(id);
      beforeStart.get(id)?.abort("lost");
      beforeStart.delete(id);
      const entry = desired.get(id);
      if (entry) expire(entry);
      desired.delete(id);
      return reconcile();
    },
    presence(id) {
      const entry = desired.get(id);
      if (entry) entry.seen = now();
    },
    freefallEnabled: (id) => !switchedOff.has(id),
    turn,
    agent: (id) => desired.get(id)?.agent,
    agentError: (id) => desired.get(id)?.aiError,
    upgrade(id, req, server, valid) {
      const entry = desired.get(id);
      if (!available(entry) || !valid())
        return new Response(null, { status: 403 });
      const audio =
        !!req.url && new URL(req.url).searchParams.get("audio") === "1";
      if (!server.upgrade(req, { data: { entry, valid, audio } }))
        return new Response(null, { status: 400 });
    },
    // Meet owns its own read-only connection even when both admin slots are full.
    subscribe(id, onFrame, onEnd) {
      const entry = desired.get(id);
      if (!available(entry, true)) throw Error("Desktop stream unavailable");
      const ip = entry.ip;
      const client = { close, received: false };
      let upstream, retry, deadline;
      let attempts = 0, liveAt;
      entry.presenter = client;
      function close() {
        if (entry.presenter !== client) return;
        entry.presenter = undefined;
        clearTimeout(retry);
        clearTimeout(deadline);
        upstream?.close();
        onEnd();
      }
      // Recover only the encoder feed of an existing presentation. Never
      // click Present again, switch pods or reconnect a stopped share.
      function connect() {
        if (entry.presenter !== client) return;
        if (
          desired.get(id) !== entry ||
          entry.ip !== ip ||
          entry.state !== "ready"
        )
          return close();
        let stream;
        try {
          stream = upstream = openStream(entry, "/presentation");
        } catch {
          return close();
        }
        stream.onerror = stream.onclose = (event) => {
          if (entry.presenter !== client || upstream !== stream) return;
          if (liveAt !== undefined && now() - liveAt >= 30000) attempts = 0;
          if (
            !client.received ||
            entry.state !== "ready" ||
            event?.code === 1008 ||
            attempts >= 3
          )
            return close();
          liveAt = undefined;
          upstream = undefined;
          stream.close();
          deadline ??= setTimeout(close, 6000);
          retry = setTimeout(connect, 250 * 2 ** attempts++);
        };
        stream.onmessage = ({ data }) => {
          if (entry.presenter !== client || stream !== upstream) return;
          if (desired.get(id) !== entry || entry.ip !== ip) return close();
          // Never forward playback audio. After an interruption the
          // existing H.264 decoder needs a fresh keyframe.
          if (!(data instanceof ArrayBuffer)) return;
          const kind = new Uint8Array(data)[0];
          if (kind !== 1 && (kind !== 0 || deadline)) return;
          if (deadline) {
            clearTimeout(deadline);
            deadline = undefined;
          }
          liveAt ??= now();
          client.received = true;
          onFrame(data);
        };
      }
      connect();
      return close;
    },
    state(id) {
      return desired.get(id)?.state ?? "stopped";
    },
  };
}

// Only the authenticated Folio server can select a pod or present its key.
export const desktopSockets = {
  idleTimeout: 120,
  maxPayloadLength: maxPasteBytes,
  backpressureLimit: 4194304,
  closeOnBackpressureLimit: true,
  open(client) {
    const { entry, valid } = client.data;
    if (!valid() || !available(entry)) return client.close(1008);
    const upstream = openStream(entry, "/stream");
    entry.clients.add(client);
    client.data.upstream = upstream;
    upstream.onmessage = ({ data }) => {
      if (!entry.clients.has(client)) return;
      if (!valid()) return client.close(1008);
      if (typeof data === "string") {
        if (/^freefall (off|on|unconfigured)$/.test(data))
          entry.setFreefall(data !== "freefall off");
        if (
          !/^freefall (on|off|unconfigured|done|blocked|timeout|stopped|unsupported|busy|error)$/.test(
            data,
          ) &&
          !/^paste (sent|error|busy)$/.test(data)
        )
          return client.close(1008);
        if (client.sendText(data) === 0) client.close();
        return;
      }
      const kind = new Uint8Array(data)[0];
      if (kind > 1 && (!client.data.audio || (kind !== 3 && kind !== 4)))
        return;
      if (client.sendBinary(data) === 0) client.close();
    };
    upstream.onerror = () => client.close(1011);
    upstream.onclose = () => client.close();
    client.data.timer = setInterval(() => {
      if (!valid()) client.close(1008);
      else client.ping();
    }, 10000);
  },
  message(client, line) {
    const { entry, upstream, valid } = client.data;
    if (
      !entry.clients.has(client) ||
      !valid() ||
      upstream?.readyState !== 1 ||
      upstream.bufferedAmount > 65536
    )
      return client.close(1008);
    if (line instanceof Uint8Array) {
      if (
        !client.data.audio ||
        line[0] !== 2 ||
        line.length < 3 ||
        line.length > 8193 ||
        line.length % 2 !== 1
      )
        return client.close(1008);
      upstream.send(line);
      return;
    }
    if (
      typeof line !== "string" ||
      /[\r\n\0]/.test(line) ||
      (line.startsWith("freefall run ")
        ? line.length > "freefall run ".length + 1000
        : Buffer.byteLength(line) >
          (line.startsWith("paste ") ? maxPasteBytes : 384))
    )
      return client.close(1008);
    if (line === "freefall off") client.data.entry.setFreefall(false);
    upstream.send(line);
  },
  close(client) {
    clearInterval(client.data.timer);
    client.data.entry.clients.delete(client);
    client.data.upstream?.close();
  },
};
