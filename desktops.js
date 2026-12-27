import { isIPv4 } from "node:net";

const role = "folio-desktop";
const port = 8080;
const prefix = "folio-";
const idleMs = 90_000;
const nameFor = (id) => prefix + id;

export function desktopPod(id, image, key) {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: nameFor(id), labels: { app: role, meeting: id } },
    spec: {
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      // Desktop egress is denied. Fail resolver requests locally without delays.
      dnsPolicy: "None",
      dnsConfig: { nameservers: ["127.0.0.1"] },
      restartPolicy: "Never",
      activeDeadlineSeconds: 43200,
      terminationGracePeriodSeconds: 5,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "desktop",
          image,
          imagePullPolicy: "IfNotPresent",
          env: [{ name: "FOLIO_DESKTOP_KEY", value: key }],
          ports: [{ name: "stream", containerPort: port }],
          readinessProbe: { tcpSocket: { port }, periodSeconds: 2 },
          securityContext: {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
          },
          resources: {
            requests: { cpu: "100m", memory: "192Mi" },
            limits: { cpu: "1", memory: "768Mi" },
          },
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

export function desktopPool(pods, image, connection, now = Date.now) {
  const desired = new Map();
  let running;
  function expire(entry) {
    for (const client of entry.clients) client.close(1000, "Desktop stopped");
    entry.clients.clear();
    entry.ip = null;
  }
  function idle(id, entry) {
    const call = entry.meet && connection(id);
    if (call?.active && call.otherParticipants === false) {
      entry.emptySince ??= now();
      return now() - entry.emptySince >= idleMs;
    }
    entry.emptySince = null;
    if (call?.active && (call.otherParticipants === true || !call.admitted))
      return false;
    if (
      entry.meet &&
      !call?.active &&
      call?.state === "Disconnected" &&
      !call.errors?.meet
    )
      return true;
    return now() - entry.seen >= idleMs;
  }
  async function sync() {
    // A slow Kubernetes API must not keep an empty meeting accessible.
    for (const [id, entry] of desired) {
      if (!idle(id, entry)) continue;
      expire(entry);
      desired.delete(id);
    }
    const list = await pods.list();
    const existing = new Set();
    for (const pod of list) {
      const { labels, name, deletionTimestamp } = pod.metadata;
      const id = labels?.meeting;
      if (labels?.app !== role || !id || name !== nameFor(id)) continue;
      existing.add(id);
      const entry = desired.get(id);
      const key = pod.spec?.containers?.[0]?.env?.find(
        (v) => v.name === "FOLIO_DESKTOP_KEY",
      )?.value;
      if (!entry || entry.key !== key) {
        if (entry) {
          expire(entry);
          entry.state = "starting";
        }
        if (!deletionTimestamp) await pods.remove(pod);
        continue;
      }
      if (
        deletionTimestamp ||
        ["Succeeded", "Failed"].includes(pod.status?.phase)
      ) {
        expire(entry);
        desired.delete(id);
        if (!deletionTimestamp) await pods.remove(pod);
        continue;
      }
      const ready = pod.status?.conditions?.some(
        (c) => c.type === "Ready" && c.status === "True",
      );
      const ip = pod.status?.podIP;
      entry.ip = ready && isIPv4(ip) ? ip : null;
      if (!entry.ip) expire(entry);
      entry.state = entry.ip
        ? "ready"
        : pod.status?.containerStatuses?.[0]?.state?.waiting?.reason ||
          "starting";
    }
    for (const [id, entry] of desired) {
      if (existing.has(id)) continue;
      expire(entry);
      entry.state = "starting";
      await pods.create(desktopPod(id, image, entry.key));
    }
  }
  function reconcile() {
    if (!running)
      running = sync()
        .catch((e) => {
          console.error("Desktop reconciliation failed", e.message);
          // An existing authenticated socket is already connected to its pod.
          // Block new connections until the next successful readiness check.
          for (const entry of desired.values()) {
            entry.ip = null;
            entry.state = "checking";
          }
        })
        .finally(() => {
          running = null;
        });
    return running;
  }
  return {
    reconcile,
    start(id, meet) {
      if (!desired.has(id)) {
        desired.set(id, {
          meet,
          key: crypto.randomUUID(),
          clients: new Set(),
          seen: now(),
          state: "starting",
        });
      }
      return reconcile();
    },
    stop(id) {
      const entry = desired.get(id);
      if (entry) expire(entry);
      desired.delete(id);
      return reconcile();
    },
    presence(id) {
      const entry = desired.get(id);
      if (entry) entry.seen = now();
    },
    upgrade(id, req, server, valid) {
      const entry = desired.get(id);
      if (!entry?.ip || !valid() || entry.clients.size >= 2)
        return new Response(null, { status: 403 });
      if (!server.upgrade(req, { data: { entry, valid } }))
        return new Response(null, { status: 400 });
    },
    state: (id) => desired.get(id)?.state || "stopped",
  };
}

// Only the authenticated Folio server can select a pod or present its key.
export const desktopSockets = {
  idleTimeout: 120,
  maxPayloadLength: 384,
  backpressureLimit: 4194304,
  closeOnBackpressureLimit: true,
  open(client) {
    const { entry, valid } = client.data;
    if (!valid() || !entry.ip || entry.clients.size >= 2)
      return client.close(1008);
    entry.clients.add(client);
    const upstream = new WebSocket(
      "ws://" + entry.ip + ":" + port + "/stream",
      {
        headers: { Authorization: "Bearer " + entry.key },
      },
    );
    client.data.upstream = upstream;
    upstream.binaryType = "arraybuffer";
    upstream.onmessage = ({ data }) => {
      if (!valid()) return client.close(1008);
      if (typeof data === "string") {
        if (
          !/^freefall (on|off|unavailable|sent|unsupported|busy|error)$/.test(
            data,
          )
        )
          return client.close(1008);
        if (client.sendText(data) === 0) client.close();
        return;
      }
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
    const { upstream, valid } = client.data;
    if (
      !valid() ||
      typeof line !== "string" ||
      /[\r\n\0]/.test(line) ||
      upstream?.readyState !== 1 ||
      upstream.bufferedAmount > 65536
    )
      return client.close(1008);
    upstream.send(line);
  },
  close(client) {
    clearInterval(client.data.timer);
    client.data.entry.clients.delete(client);
    client.data.upstream?.close();
  },
};
