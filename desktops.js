import { isIPv4 } from "node:net";

const role = "folio-desktop";
const prefix = "folio-";
const idleMs = 90_000;
const nameFor = (id) => prefix + id;

export function desktopPod(id, image, instance) {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: nameFor(id), labels: { app: role, meeting: id, instance } },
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
      if (!entry || entry.instance !== pod.metadata.labels.instance) {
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
      await pods.create(desktopPod(id, image, entry.instance));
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
          instance: crypto.randomUUID(),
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
    state: (id) => desired.get(id)?.state || "stopped",
  };
}
