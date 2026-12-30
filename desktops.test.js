import { test, expect, mock, spyOn } from "bun:test";
import { installTools } from "./meet/tools.js";
import { adminVoice } from "./meet/admin-voice.js";
import { wav } from "./media.js";
import { adminAccess } from "./admin.js";
import { desktopPool, desktopSockets } from "./desktops.js";

const origin = "https://folio.example.invalid";
const password = "an-integration-test-password-only";
const id = "7835333b-c498-4d32-9e8b-644c582c26df";
test("private page, socket and logout require the correct admin origin and session", async () => {
  const guard = adminAccess(origin, password);
  const url = origin + "/" + id + "/stream";
  expect((await guard(new Request(url))).status).toBe(401);
  const post = {
    method: "POST",
    headers: { origin, "Content-Type": "application/x-www-form-urlencoded" },
  };
  const login = await guard(
    new Request(origin + "/login", { ...post, body: "password=" + password }),
  );
  expect(login.status).toBe(303);
  const set = login.headers.get("set-cookie");
  for (const flag of ["Secure", "HttpOnly", "SameSite=Strict", "__Host-"])
    expect(set).toContain(flag);
  const cookie = set.split(";")[0];
  const session = await guard(
    new Request(url, { headers: { cookie, origin, upgrade: "websocket" } }),
  );
  expect(session.valid()).toBe(true);
  expect(
    (
      await guard(
        new Request(url, {
          headers: {
            cookie,
            origin: "https://foreign.invalid",
            upgrade: "websocket",
          },
        }),
      )
    ).status,
  ).toBe(403);
  await guard(
    new Request(origin + "/logout", {
      method: "POST",
      headers: { cookie, origin },
    }),
  );
  expect(session.valid()).toBe(false);
});

function setup(request = async () => ({ display: "ready" })) {
  let clock = 0;
  const pods = new Map();
  const list = mock(async () => [...pods.values()]);
  const call = { active: true, admitted: true, otherParticipants: true };
  let creates = 0;
  const pool = desktopPool(
    {
      list,
      create: async (pod) => {
        creates++;
        pod.metadata.uid = crypto.randomUUID();
        pods.set(pod.metadata.name, pod);
      },
      remove: async (pod) => pods.delete(pod.metadata.name),
    },
    "test-image",
    () => call,
    () => clock,
    request || undefined,
  );
  return {
    pool,
    call,
    pods,
    list,
    advance: (ms) => (clock += ms),
    creates: () => creates,
  };
}
test("desktop pods inherit speech affinity only when configured", async () => {
  const prior = process.env.FOLIO_DESKTOP_AFFINITY;
  const affinity = {
    nodeAffinity: {
      requiredDuringSchedulingIgnoredDuringExecution: {
        nodeSelectorTerms: [
          {
            matchExpressions: [
              {
                key: "kubernetes.io/hostname",
                operator: "NotIn",
                values: ["slow-node"],
              },
            ],
          },
        ],
      },
    },
  };
  try {
    const { pool, pods } = setup();
    delete process.env.FOLIO_DESKTOP_AFFINITY;
    await pool.start(id, false);
    expect(pods.get("folio-" + id).spec).not.toHaveProperty("affinity");
    process.env.FOLIO_DESKTOP_AFFINITY = JSON.stringify(affinity);
    const other = crypto.randomUUID();
    await pool.start(other, true);
    expect(pods.get("folio-" + other).spec.affinity).toEqual(affinity);
  } finally {
    if (prior === undefined) delete process.env.FOLIO_DESKTOP_AFFINITY;
    else process.env.FOLIO_DESKTOP_AFFINITY = prior;
  }
});
test("one isolated pod per meeting and access only when ready", async () => {
  const { pool, pods, creates } = setup();
  await Promise.all([pool.start(id, false), pool.start(id, false)]);
  await pool.reconcile();
  expect(creates()).toBe(1);
  const pod = [...pods.values()][0];
  expect(pod.spec.automountServiceAccountToken).toBe(false);
  expect(pod.spec.restartPolicy).toBe("Never");
  expect(pod.spec.dnsConfig).toBeUndefined();
  expect(pod.spec.dnsPolicy).not.toBe("None");
  expect(
    pod.metadata.annotations["kubectl.kubernetes.io/default-container"],
  ).toBe("desktop");
  expect(pod.spec.securityContext.fsGroup).toBe(1000);
  expect(pod.spec.containers.map((c) => c.name)).toEqual([
    "gateway",
    "desktop",
  ]);
  const [container, desktop] = pod.spec.containers;
  const runtime = { name: "XDG_RUNTIME_DIR", value: "/tmp/folio/runtime" };
  expect(desktop.env).toEqual([runtime]);
  expect(desktop.image).toBe(container.image);
  expect(desktop.volumeMounts).toEqual([
    { name: "runtime", mountPath: "/tmp/folio" },
  ]);
  expect(container.volumeMounts).toEqual(desktop.volumeMounts);
  expect(container.env).toContainEqual(runtime);
  expect(container.env[0]).toEqual({
    name: "FOLIO_DESKTOP_KEY",
    value: expect.any(String),
  });
  expect(container.env).toContainEqual({
    name: "FREEFALL_PROVIDER",
    value: process.env.FREEFALL_PROVIDER || "openrouter:openai/gpt-4.1-mini",
  });
  expect(container.env).toContainEqual({
    name: "FREEFALL_API_KEY",
    valueFrom: {
      secretKeyRef: {
        name: process.env.FREEFALL_SECRET || "folio-freefall",
        key: process.env.FREEFALL_KEY || "OPENROUTER_API_KEY",
        optional: true,
      },
    },
  });
  for (const c of pod.spec.containers) {
    expect(c.securityContext.allowPrivilegeEscalation).toBe(false);
    expect(c.securityContext.capabilities.drop).toEqual(["ALL"]);
    expect(c.startupProbe.tcpSocket.port).toBe(8080);
    expect(c.livenessProbe).toBeDefined();
  }
  expect(container.readinessProbe.tcpSocket.port).toBe(8080);
  expect(JSON.stringify(pod.metadata)).not.toContain(container.env[0].value);
  expect(pool.upgrade(id, {}, {}, () => true).status).toBe(403);
  pod.status = {
    podIP: "10.244.0.12",
    conditions: [{ type: "Ready", status: "True" }],
  };
  await pool.reconcile();
  expect(pool.state(id)).toBe("ready");
  const other = crypto.randomUUID();
  await pool.start(other, false);
  expect(pods.size).toBe(2);
  expect(pods.get("folio-" + other).spec.containers[0].env[0].value).not.toBe(
    container.env[0].value,
  );
  await pool.stop(id);
  expect(pods.size).toBe(1);
  expect(pool.state(other)).toBe("starting");
});
test("visible admin keeps a standalone desktop until the last viewer leaves", async () => {
  const { pool, pods, advance } = setup();
  await pool.start(id, false);
  advance(70000);
  pool.presence(id);
  advance(70000);
  await pool.reconcile();
  expect(pods.size).toBe(1);
  advance(21000);
  await pool.reconcile();
  expect(pods.size).toBe(0);
});
test("a meeting with humans stays alive and an empty call shuts down after the grace period", async () => {
  const { pool, pods, call, advance } = setup();
  await pool.start(id, true);
  advance(120000);
  await pool.reconcile();
  expect(pods.size).toBe(1);
  call.otherParticipants = false;
  await pool.reconcile();
  advance(91000);
  pool.presence(id);
  await pool.reconcile();
  expect(pods.size).toBe(0);
});
test("a missing roster or returning participant resets the empty-room timer", async () => {
  for (const roster of [undefined, true]) {
    const { pool, pods, call, advance } = setup();
    await pool.start(id, true);
    call.otherParticipants = false;
    await pool.reconcile();
    advance(80000);
    call.otherParticipants = roster;
    await pool.reconcile();
    advance(100000);
    await pool.reconcile();
    expect(pods.size).toBe(1);
    call.otherParticipants = false;
    await pool.reconcile();
    advance(89999);
    await pool.reconcile();
    expect(pods.size).toBe(1);
    advance(1);
    await pool.reconcile();
    expect(pods.size).toBe(0);
    call.otherParticipants = true;
    await pool.reconcile();
    expect(pods.size).toBe(0);
  }
});
test("an explicit desktop after leaving stays standalone until the Listener rejoins", async () => {
  const { pool, pods, call, advance } = setup();
  Object.assign(call, { active: false, state: "Disconnected" });
  await pool.start(id, true);
  expect(pods.size).toBe(1);
  advance(80000);
  pool.presence(id);
  advance(20000);
  await pool.reconcile();
  expect(pods.size).toBe(1);
  expect(call.active).toBe(false);
  call.active = true;
  await pool.reconcile();
  advance(100000);
  await pool.reconcile();
  expect(pods.size).toBe(1);
  call.active = false;
  await pool.reconcile();
  expect(pods.size).toBe(0);
});
test("a disconnected call and orphans are reclaimed without touching unrelated pods", async () => {
  const { pool, pods, call } = setup();
  await pool.start(id, true);
  pods.set("other", {
    metadata: { name: "other", labels: { app: "unrelated" } },
  });
  Object.assign(call, { active: false, state: "Disconnected" });
  await pool.reconcile();
  expect([...pods.keys()]).toEqual(["other"]);
  await pool.start(id, false);
  const pod = pods.get("folio-" + id);
  await pool.stop(id);
  pods.set(pod.metadata.name, pod);
  await pool.reconcile();
  expect([...pods.keys()]).toEqual(["other"]);
});

test("upgrades require a current session and stop with the specific pod", async () => {
  const { pool, pods } = setup();
  await pool.start(id, false);
  const pod = pods.get("folio-" + id);
  pod.status = {
    podIP: "10.244.0.13",
    conditions: [{ type: "Ready", status: "True" }],
  };
  await pool.reconcile();
  expect(pool.upgrade(id, {}, {}, () => false).status).toBe(403);
  let entry;
  const server = {
    upgrade(_, { data }) {
      entry = data.entry;
      return true;
    },
  };
  expect(pool.upgrade(id, {}, server, () => true)).toBeUndefined();
  expect(entry.ip).toBe(pod.status.podIP);
  let closed = 0;
  for (let i = 0; i < 2; i++)
    entry.clients.add({
      close() {
        closed++;
      },
    });
  expect(pool.upgrade(id, {}, server, () => true).status).toBe(403);
  pod.spec.containers[0].env[0].value = "different-instance";
  await pool.reconcile();
  expect(closed).toBe(2);
  expect(pods.size).toBe(0);
  expect(pool.upgrade(id, {}, server, () => true).status).toBe(403);
});

function interceptStreams() {
  const streams = [];
  const spy = spyOn(globalThis, "WebSocket").mockImplementation(
    (url, { headers }) => {
      const stream = {
        url,
        headers,
        readyState: 1,
        bufferedAmount: 0,
        send: mock(),
        close: mock(),
      };
      streams.push(stream);
      return stream;
    },
  );
  return { streams, restore: () => spy.mockRestore() };
}

test("Meet has a dedicated video stream even when both admin slots are full", async () => {
  const { pool, pods } = setup();
  const frame = new Uint8Array([1, 0, 0, 0, 1]).buffer;
  const video = mock(),
    end = mock();
  await pool.start(id, true);
  expect(() => pool.subscribe(id, video, end)).toThrow("unavailable");
  const pod = pods.get("folio-" + id);
  pod.status = {
    podIP: "10.244.0.9",
    conditions: [{ type: "Ready", status: "True" }],
  };
  await pool.reconcile();
  const { streams, restore } = interceptStreams();
  const admin = {
    sendText: mock(() => 1),
    sendBinary: mock(() => 1),
    close: mock(),
  };
  const second = {
    sendText: mock(() => 1),
    sendBinary: mock(() => 1),
    close: mock(),
  };
  const server = {
    upgrade(_, { data }) {
      const client = admin.data ? second : admin;
      client.data = data;
      desktopSockets.open(client);
      return true;
    },
  };
  try {
    pool.upgrade(
      id,
      { url: origin + "/" + id + "/stream?audio=1" },
      server,
      () => true,
    );
    pool.upgrade(id, {}, server, () => true);
    expect(streams.map((s) => s.url)).toEqual(
      Array(2).fill("ws://10.244.0.9:8080/stream"),
    );
    const unsubscribe = pool.subscribe(id, video, end);
    const upstream = streams[2];
    expect(upstream.url).toBe("ws://10.244.0.9:8080/presentation");
    expect(upstream.headers.Authorization).toBe(
      "Bearer " + pod.spec.containers[0].env[0].value,
    );
    expect(upstream.binaryType).toBe("arraybuffer");
    expect(() => pool.subscribe(id, video, end)).toThrow("unavailable");
    expect(pool.upgrade(id, {}, server, () => true).status).toBe(403);
    upstream.onmessage({ data: frame });
    for (const data of [
      Uint8Array.of(3, 1, 2).buffer,
      Uint8Array.of(4).buffer,
    ]) {
      upstream.onmessage({ data });
      admin.data.upstream.onmessage({ data });
      second.data.upstream.onmessage({ data });
      expect(admin.sendBinary).toHaveBeenCalledWith(data);
    }
    expect(second.sendBinary).not.toHaveBeenCalled();
    for (const data of [
      "freefall off",
      "freefall unconfigured",
      "freefall done",
      "freefall timeout",
      "freefall stopped",
      "freefall blocked",
      "paste sent",
      "paste busy",
      "paste error",
    ]) {
      upstream.onmessage({ data });
      admin.data.upstream.onmessage({ data });
      expect(admin.sendText).toHaveBeenCalledWith(data);
    }
    expect(video.mock.calls).toEqual([[frame]]);
    expect(upstream.send).not.toHaveBeenCalled();
    expect(admin.close).not.toHaveBeenCalled();
    admin.data.upstream.onmessage({ data: "paste arbitrary" });
    expect(admin.close).toHaveBeenCalledWith(1008);
    upstream.onerror();
    upstream.onclose();
    unsubscribe();
    upstream.onmessage({ data: frame });
    expect(video).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(upstream.close).toHaveBeenCalledTimes(1);
    expect(admin.data.entry.clients.size).toBe(2);
    const stop = pool.subscribe(id, video, end);
    upstream.onclose();
    streams[3].onmessage({ data: frame });
    expect(video).toHaveBeenCalledTimes(2);
    stop();
  } finally {
    restore();
    if (admin.data) desktopSockets.close(admin);
    if (second.data) desktopSockets.close(second);
  }
});

test("a stopped or expired meeting ends only its own presentation", async () => {
  const { pool, pods, advance, call } = setup();
  const other = crypto.randomUUID();
  await pool.start(id, true);
  await pool.start(other, false);
  for (const [index, pod] of [...pods.values()].entries())
    pod.status = {
      podIP: "10.244.0." + (10 + index),
      conditions: [{ type: "Ready", status: "True" }],
    };
  await pool.reconcile();
  const { streams, restore } = interceptStreams();
  try {
    const video = mock(),
      end = mock(),
      otherEnd = mock();
    pool.subscribe(id, video, end);
    const unsubscribe = pool.subscribe(other, mock(), otherEnd);
    expect(streams[0].headers.Authorization).not.toBe(
      streams[1].headers.Authorization,
    );
    call.otherParticipants = false;
    await pool.reconcile();
    advance(91000);
    pool.presence(other);
    await pool.reconcile();
    expect(end).toHaveBeenCalledTimes(1);
    expect(streams[0].close).toHaveBeenCalledTimes(1);
    streams[0].onmessage({ data: new ArrayBuffer(4) });
    expect(video).not.toHaveBeenCalled();
    expect(otherEnd).not.toHaveBeenCalled();
    expect(() => pool.subscribe(id, video, end)).toThrow("unavailable");
    unsubscribe();
    unsubscribe();
    expect(otherEnd).toHaveBeenCalledTimes(1);
    pool.subscribe(other, mock(), otherEnd);
    await pool.stop(other);
    expect(otherEnd).toHaveBeenCalledTimes(2);
  } finally {
    restore();
  }
});

test("only active authenticated audio viewers can stream bounded microphone frames", () => {
  const upstream = { readyState: 1, bufferedAmount: 0, send: mock() };
  const client = {
    data: { audio: true, valid: () => true, upstream },
    close: mock(),
  };
  client.data.entry = { clients: new Set([client]) };
  const block = Buffer.alloc(8193, 2);
  desktopSockets.message(client, block);
  expect(upstream.send).toHaveBeenCalledWith(block);
  for (const payload of [
    Buffer.of(3, 0, 0),
    Buffer.of(2),
    Buffer.of(2, 0),
    Buffer.alloc(8195, 2),
  ]) {
    desktopSockets.message(client, payload);
    expect(client.close).toHaveBeenCalledWith(1008);
    client.close.mockClear();
  }
  client.data.audio = false;
  desktopSockets.message(client, block);
  client.data.audio = true;
  client.data.valid = () => false;
  desktopSockets.message(client, block);
  expect(client.close).toHaveBeenCalledTimes(2);
  expect(upstream.send).toHaveBeenCalledTimes(1);
});

test("admin tasks allow 1000 characters, clipboard and raw controls have separate byte limits", () => {
  const upstream = { readyState: 1, bufferedAmount: 0, send: mock() };
  const client = { data: { valid: () => true, upstream }, close: mock() };
  client.data.entry = { clients: new Set([client]) };
  const paste = "paste " + JSON.stringify("é".repeat(8188));
  expect(Buffer.byteLength(paste)).toBe(desktopSockets.maxPayloadLength);
  desktopSockets.message(client, paste);
  expect(upstream.send).toHaveBeenCalledWith(paste);
  const task = "freefall run " + "é".repeat(1000);
  desktopSockets.message(client, task);
  expect(upstream.send).toHaveBeenCalledWith(task);
  expect(client.close).not.toHaveBeenCalled();
  for (const data of [
    paste + " ",
    "text " + "é".repeat(190),
    "freefall run " + "x".repeat(1001),
    "freefall run x\nkey 1 2 KeyS",
    'paste "bad\nline"',
    "paste \0",
    "paste \r",
    new Uint8Array(1),
  ]) {
    desktopSockets.message(client, data);
    expect(client.close).toHaveBeenCalledWith(1008);
    client.close.mockClear();
  }
  expect(upstream.send).toHaveBeenCalledTimes(2);
});

test("readiness and admin access fail closed on API loss", async () => {
  let pod;
  let unavailable = false;
  const pool = desktopPool(
    {
      async list() {
        if (unavailable) throw Error("offline");
        return pod ? [pod] : [];
      },
      async create(value) {
        pod = value;
      },
    },
    "desktop-image",
    () => null,
    Date.now,
    async () => ({ display: "ready" }),
  );
  await pool.start(id, false);
  pod.status = {
    podIP: "10.244.0.42",
    conditions: [{ type: "Ready", status: "True" }],
  };
  await pool.reconcile();
  expect(pool.state(id)).toBe("ready");
  unavailable = true;
  await pool.reconcile();
  expect(pool.state(id)).toBe("checking");
  expect(pool.upgrade(id, {}, {}, () => true).status).toBe(403);
});

const readyPod = {
  podIP: "10.244.0.21",
  conditions: [{ type: "Ready", status: "True" }],
};
const configured = {
  enabled: true,
  configured: true,
  display: "ready",
  revision: 3,
};
async function provisioned(request) {
  const env = setup(request);
  await env.pool.start(id, true);
  const pod = env.pods.get("folio-" + id);
  pod.status = readyPod;
  return { ...env, pod };
}

test("a room move keeps the pod, viewer and Freefall switch through disconnect and resets the empty timer", async () => {
  const { pool, call, advance, creates, pods, pod } = await provisioned();
  call.otherParticipants = false;
  await pool.reconcile();
  const viewer = { close: mock() };
  const server = {
    upgrade(_, { data }) {
      data.entry.clients.add(viewer);
      data.entry.setFreefall(false);
      return true;
    },
  };
  expect(pool.upgrade(id, {}, server, () => true)).toBeUndefined();
  advance(85000);
  const release = pool.holdForMove(id);
  Object.assign(call, { active: false, state: "Disconnected" });
  advance(100000);
  await pool.reconcile();
  expect(pool.state(id)).toBe("ready");
  Object.assign(call, { active: true, state: "Transcribing" });
  release(true);
  await pool.reconcile();
  advance(89999);
  await pool.reconcile();
  expect(pods.get("folio-" + id)).toBe(pod);
  expect(creates()).toBe(1);
  expect(viewer.close).not.toHaveBeenCalled();
  expect(pool.freefallEnabled(id)).toBe(false);
  advance(1);
  await pool.reconcile();
  expect(pods.size).toBe(0);
  expect(viewer.close).toHaveBeenCalledTimes(1);
});

test("attaching a Meet promotes a standalone desktop to the new Listener's lifecycle", async () => {
  const { pool, pods, advance, call } = setup(async (_, path) =>
    path === "handoff" ? { ready: true } : configured,
  );
  call.active = false;
  await pool.start(id, false);
  const pod = pods.get("folio-" + id);
  pod.status = readyPod;
  await pool.reconcile();
  expect(pool.agent(id)).toBeUndefined();
  const release = pool.holdForMove(id);
  call.active = true;
  release(true);
  advance(100000);
  await pool.reconcile();
  expect(pods.get("folio-" + id)).toBe(pod);
  expect(pool.agent(id)?.revision).toBe(configured.revision);
  Object.assign(call, { active: false, state: "Disconnected" });
  await pool.reconcile();
  expect(pods.size).toBe(0);
});

test("a failed move releases the hold without changing the standalone idle deadline", async () => {
  const { pool, advance, pods } = setup();
  await pool.start(id, false);
  const release = pool.holdForMove(id);
  advance(90000);
  await pool.reconcile();
  expect(pods.size).toBe(1);
  release(false);
  await pool.reconcile();
  expect(pods.size).toBe(0);
});

test("a cancelled startup cannot time out and stop the next Listener's desktop", async () => {
  const { pool } = setup();
  const session = { id, admitted: true };
  installTools(session, "abc-defg-hij", mock(), pool, async () => ({
    tool: "share_screen",
  }));
  let now = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const sleep = spyOn(Bun, "sleep").mockImplementation(async () => {
    session.stopped = true;
    session.freefall.close();
    now = 600000;
  });
  try {
    await session.forward("chat", "share please");
    expect(pool.state(id)).toBe("starting");
  } finally {
    sleep.mockRestore();
    clock.mockRestore();
    session.freefall.close();
  }
});

const slowRead = new DOMException("slow read", "TimeoutError");
test("a pending Meet voice request survives slow pod lists and runs exactly once after handoff", async () => {
  const jobs = [];
  const { pool, pods, list, creates } = setup(async (_, path, body) => {
    if (path === "handoff") return { ready: true };
    if (path === "tasks") {
      jobs.push(body.task);
      return { status: "done", actions: 1 };
    }
    return configured;
  });
  const task = "Find the weekly report";
  const starting = Promise.withResolvers();
  const session = { id, admitted: true, notify: () => starting.resolve() };
  installTools(session, "abc-defg-hij", mock(), pool, async () => ({
    tool: "desktop_task",
    task,
  }));
  try {
    const pending = session.forward("speech", "Hey Folio, " + task);
    await starting.promise;
    await pool.reconcile();
    const turn = pool.turn(id);
    list.mockRejectedValueOnce(slowRead).mockRejectedValueOnce(slowRead);
    await pool.reconcile();
    expect(turn.aborted).toBe(false);
    expect(pool.agent(id)).toBeUndefined();
    expect(pool.upgrade(id, {}, {}, () => true).status).toBe(403);
    expect(jobs).toEqual([]);
    pods.get("folio-" + id).status = readyPod;
    await pool.reconcile();
    await pending;
    expect(creates()).toBe(1);
    expect(jobs).toEqual([task]);
  } finally {
    session.freefall.close();
  }
});

test("a stop still cancels a never-connected desktop during a pod list outage", async () => {
  const { pool, list } = setup();
  await pool.start(id, true);
  const turn = pool.turn(id);
  list.mockRejectedValueOnce(slowRead).mockRejectedValueOnce(slowRead);
  await pool.reconcile();
  expect(turn.aborted).toBe(false);
  await pool.stop(id);
  expect(turn.aborted).toBe(true);
  expect(pool.state(id)).toBe("stopped");
});

async function streaming() {
  const request = mock(async (_, path) =>
    path === "handoff" ? { ready: true } : configured,
  );
  const { pool, pod, list } = await provisioned(request);
  await pool.reconcile();
  request.mockClear();
  const { streams, restore } = interceptStreams();
  const video = mock(),
    end = mock();
  const stop = pool.subscribe(id, video, end);
  const frame = () => streams[0].onmessage({ data: new ArrayBuffer(5) });
  const outage = async () => {
    list.mockRejectedValueOnce(slowRead).mockRejectedValueOnce(slowRead);
    await pool.reconcile();
  };
  return { pool, pod, list, request, video, end, stop, frame, outage, restore, streams };
}

test("a failed Freefall poll cancels work without stopping the active video", async () => {
  const { pool, request, frame, end, video, stop, restore } = await streaming();
  try {
    frame();
    const prior = pool.agent(id);
    request.mockRejectedValueOnce(slowRead);
    await pool.reconcile();
    expect(prior.signal.reason).toBe("checking");
    expect(pool.agent(id)).toBeUndefined();
    await pool.reconcile();
    expect(pool.agent(id)?.signal.aborted).toBe(false);
    frame();
    expect(video).toHaveBeenCalledTimes(2);
    expect(end).not.toHaveBeenCalled();
  } finally {
    stop();
    restore();
  }
});

test("a dropped presentation recovers at a fresh keyframe on the same desktop", async () => {
  const { streams, video, end, stop, frame, restore } = await streaming();
  try {
    frame();
    streams[0].onerror();
    streams[0].onclose();
    await Bun.sleep(320);
    expect(streams).toHaveLength(2);
    expect(streams[1].url).toBe(streams[0].url);
    frame();
    streams[1].onmessage({ data: Uint8Array.of(0, 7).buffer });
    expect(video).toHaveBeenCalledTimes(1);
    const key = Uint8Array.of(1, 5).buffer;
    streams[1].onmessage({ data: key });
    expect(video).toHaveBeenLastCalledWith(key);
    expect(end).not.toHaveBeenCalled();
    streams[1].onclose({ code: 1008 });
    expect(end).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    restore();
  }
});

test("stopping during video recovery cancels the retry", async () => {
  const { streams, end, stop, frame, restore } = await streaming();
  try {
    frame();
    streams[0].onclose();
    stop();
    await Bun.sleep(320);
    expect(streams).toHaveLength(1);
    expect(end).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    restore();
  }
});

test("a single list timeout keeps the lease, a second keeps only the established share until recovery", async () => {
  const { pool, list, frame, video, end, stop, request, outage, restore } =
    await streaming();
  const admin = { close: mock(), sendText: mock(() => 1) };
  try {
    frame();
    const lease = pool.agent(id);
    const server = {
      upgrade(_, { data }) {
        admin.data = data;
        desktopSockets.open(admin);
        return true;
      },
    };
    pool.upgrade(id, {}, server, () => true);
    list.mockRejectedValueOnce(slowRead);
    await pool.reconcile();
    expect(pool.agent(id)).toBe(lease);
    expect(lease.signal.aborted).toBe(false);
    expect(admin.close).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([, path]) => path)).toEqual(["freefall"]);
    request.mockClear();
    await outage();
    expect(lease.signal.reason).toBe("checking");
    expect(pool.state(id)).toBe("checking");
    expect(pool.agent(id)).toBeUndefined();
    expect(pool.upgrade(id, {}, {}, () => true).status).toBe(403);
    expect(admin.close).toHaveBeenCalledTimes(1);
    desktopSockets.message(admin, "freefall off");
    expect(admin.data.upstream.send).not.toHaveBeenCalled();
    admin.data.upstream.onmessage({ data: "freefall off" });
    expect(pool.freefallEnabled(id)).toBe(true);
    await expect(
      lease.execute({}, new AbortController().signal),
    ).rejects.toBeDefined();
    expect(request).not.toHaveBeenCalled();
    frame();
    expect(video).toHaveBeenCalledTimes(2);
    await pool.reconcile();
    expect(pool.state(id)).toBe("ready");
    expect(pool.agent(id)?.signal.aborted).toBe(false);
    expect(pool.agent(id)).not.toBe(lease);
    frame();
    expect(video).toHaveBeenCalledTimes(3);
    expect(end).not.toHaveBeenCalled();
  } finally {
    if (admin.data) desktopSockets.close(admin);
    stop();
    restore();
  }
});

test("a repeated outage never renews the share's 45 second deadline", async () => {
  const { pool, frame, video, end, stop, outage, restore } = await streaming();
  const timer = spyOn(globalThis, "setTimeout");
  try {
    frame();
    await outage();
    await outage();
    expect(timer).toHaveBeenCalledTimes(1);
    const [[expire, ms]] = timer.mock.calls;
    expect(ms).toBe(45_000);
    expire();
    frame();
    expect(video).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(() => pool.subscribe(id, video, end)).toThrow("unavailable");
  } finally {
    timer.mockRestore();
    stop();
    restore();
  }
});

test("a pending stream or a changed pod, hard error or stop during grace closes the share", async () => {
  for (const change of [
    "pending",
    "ip",
    "uid",
    "key",
    "unready",
    "error",
    "stop",
  ]) {
    const {
      pool,
      pod,
      list,
      frame,
      video,
      end,
      stop,
      request,
      outage,
      restore,
    } = await streaming();
    try {
      if (change !== "pending") frame();
      await outage();
      if (change === "ip") pod.status = { ...readyPod, podIP: "10.244.0.99" };
      if (change === "uid") pod.metadata.uid = crypto.randomUUID();
      if (change === "key") pod.spec.containers[0].env[0].value = "different";
      if (change === "unready") pod.status = {};
      if (change === "error") list.mockRejectedValueOnce(Error("denied"));
      if (change === "stop") await pool.stop(id);
      else if (change !== "pending") await pool.reconcile();
      frame();
      expect(video).toHaveBeenCalledTimes(change === "pending" ? 0 : 1);
      expect(end).toHaveBeenCalledTimes(1);
      expect(request).not.toHaveBeenCalled();
      expect(pool.upgrade(id, {}, {}, () => true).status).toBe(403);
    } finally {
      stop();
      restore();
    }
  }
});

test("no desktop is created by inspecting AI availability", async () => {
  const { pool, creates } = setup();
  expect(pool.agent(id)).toBeUndefined();
  expect(pool.state(id)).toBe("stopped");
  await pool.reconcile();
  expect(creates()).toBe(0);
});

test("manual display can run without AI, and only an acknowledged handoff permits execution", async () => {
  let display = "starting";
  let configuredKey = false;
  let ready = false;
  const handoff = mock(async () =>
    ready ? { ready: true } : { status: "error" },
  );
  const { pool } = await provisioned(async (_, path, body) => {
    if (path === "handoff") return handoff(body);
    return { ...configured, display, configured: configuredKey };
  });
  await pool.reconcile();
  expect(pool.agent(id)).toBeUndefined();
  display = "ready";
  await pool.reconcile();
  expect(pool.state(id)).toBe("ready");
  expect(pool.agentError(id)).toBe("unconfigured");
  expect(handoff).not.toHaveBeenCalled();
  configuredKey = true;
  await pool.reconcile();
  expect(pool.agent(id)).toBeUndefined();
  expect(pool.agentError(id)).toBe("error");
  ready = true;
  await pool.reconcile();
  const agent = pool.agent(id);
  expect(agent.revision).toBe(3);
  await pool.reconcile();
  expect(pool.agent(id)).toBe(agent);
  expect(handoff.mock.calls).toEqual([[{ revision: 3 }], [{ revision: 3 }]]);
});

test("the desktop receives binary audio only on its authenticated lease", async () => {
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (url.endsWith("/handoff")) return Response.json({ ready: true });
    if (url.endsWith("/speech"))
      return Response.json({ language: "en", segments: [] });
    return Response.json(configured);
  });
  try {
    const { pool, pod } = await provisioned(null);
    await pool.reconcile();
    const lease = pool.agent(id);
    const wav = Buffer.alloc(384044, 7);
    const controller = new AbortController();
    await lease.transcribe(wav, controller.signal);
    const [url, options] = fetcher.mock.calls.at(-1);
    expect(url).toBe("http://10.244.0.21:8080/speech");
    expect(options.headers).toEqual({
      Authorization: "Bearer " + pod.spec.containers[0].env[0].value,
      "Content-Type": "audio/wav",
      "X-Folio-Revision": "3",
      "X-Folio-Source": "meet",
    });
    expect(options.body).toBe(wav);
    expect(options.redirect).toBe("error");
    await lease.transcribe(wav, controller.signal, "admin_voice");
    expect(fetcher.mock.calls.at(-1)[1].headers["X-Folio-Source"]).toBe(
      "admin_voice",
    );
    controller.abort();
    await expect(lease.transcribe(wav, controller.signal)).rejects.toThrow();
    expect(
      fetcher.mock.calls.filter(([url]) => url.endsWith("/speech")),
    ).toHaveLength(2);
  } finally {
    fetcher.mockRestore();
  }
});

test("authenticated gateway binds decisions and work to the current desktop revision", async () => {
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (url.endsWith("/handoff")) return Response.json({ ready: true });
    if (url.endsWith("/events"))
      return Response.json({ tool: "desktop_task", task: "all words" });
    if (url.endsWith("/tasks"))
      return Response.json({ status: "done", actions: 3 });
    return Response.json(configured);
  });
  try {
    const { pool, pod } = await provisioned(null);
    await pool.reconcile();
    const lease = pool.agent(id);
    const signal = new AbortController().signal;
    const event = {
      source: "chat",
      text: "@Folio all words",
      context: { sharing: false, starting: false },
    };
    const task = {
      id: crypto.randomUUID(),
      task: "all words",
      issued: 5,
      sharing: false,
    };
    expect(await lease.decide(event, signal)).toEqual({
      tool: "desktop_task",
      task: "all words",
    });
    expect(await lease.execute(task, signal)).toEqual({
      status: "done",
      actions: 3,
    });
    const calls = fetcher.mock.calls.map(([url, options]) => {
      expect(options.redirect).toBe("error");
      expect(options.headers.Authorization).toBe(
        "Bearer " + pod.spec.containers[0].env[0].value,
      );
      expect(url).toStartWith("http://10.244.0.21:8080/");
      return [new URL(url).pathname, options.body && JSON.parse(options.body)];
    });
    expect(calls).toEqual([
      ["/display", {}],
      ["/freefall", undefined],
      ["/handoff", { revision: 3 }],
      ["/events", { ...event, revision: 3 }],
      ["/freefall", undefined],
      ["/tasks", { ...task, revision: 3 }],
    ]);
  } finally {
    fetcher.mockRestore();
  }
});

test("off, manual revision changes and pod loss invalidate outstanding decisions", async () => {
  for (const change of ["switch", "revision", "unready", "removed"]) {
    const event = Promise.withResolvers();
    let revision = 3;
    const { pool, pod, pods } = await provisioned(async (_, path) => {
      if (path === "events") return event.promise;
      if (path === "handoff") return { ready: true };
      return { ...configured, revision };
    });
    await pool.reconcile();
    const agent = pool.agent(id);
    const prior = agent.decide(
      { source: "chat", text: "a" },
      new AbortController().signal,
    );
    if (change === "switch") {
      let client;
      pool.upgrade(
        id,
        {},
        {
          upgrade(_, c) {
            client = c;
            return true;
          },
        },
        () => true,
      );
      client.data.entry.setFreefall(false);
      client.data.entry.setFreefall(true);
    }
    if (change === "revision") revision++;
    if (change === "unready") pod.status = {};
    if (change === "removed") pods.clear();
    if (change !== "revision") await pool.reconcile();
    event.resolve({ tool: "share_screen" });
    await expect(prior).rejects.toBeDefined();
    expect(agent.signal.aborted).toBe(true);
    await expect(
      agent.execute({}, new AbortController().signal),
    ).rejects.toBeDefined();
    expect(pool.agent(id)).not.toBe(agent);
    if (change === "removed") expect(pods.size).toBe(0);
  }
});

test("a recording from before first startup cannot run after the desktop stops", async () => {
  const { pool } = setup();
  const s = { id, admitted: true };
  const decide = mock(async () => ({ tool: "leave" }));
  installTools(s, "abc-defg-hij", mock(), pool, decide);
  const started = Promise.withResolvers();
  const decoded = Promise.withResolvers();
  const recognizer = spyOn(globalThis, "fetch").mockImplementation(() => {
    started.resolve();
    return decoded.promise;
  });
  try {
    const response = adminVoice(
      s,
      new Request(origin + "/" + id + "/voice", {
        method: "POST",
        headers: { "Content-Type": "audio/wav" },
        body: wav(Buffer.alloc(32000, 1)),
      }),
      () => true,
    );
    await started.promise;
    await pool.start(id, true);
    await pool.stop(id);
    decoded.resolve(Response.json({ segments: [{ text: "Leave the call" }] }));
    expect((await response).status).toBe(409);
    expect(decide).not.toHaveBeenCalled();
    expect(s.stopped).toBeFalsy();
    expect(s.freefall.turn().aborted).toBe(false);
  } finally {
    recognizer.mockRestore();
    s.freefall.close();
  }
});

test("an earlier meeting decision cannot survive the first desktop being switched off and on", async () => {
  const { pool, pods } = setup();
  const s = { id, admitted: true };
  const reply = Promise.withResolvers();
  installTools(s, "abc-defg-hij", mock(), pool, () => reply.promise);
  const leaving = s.forward("chat", "@Folio leave");
  expect(pods.size).toBe(0);
  await pool.start(id, true);
  pods.get("folio-" + id).status = readyPod;
  await pool.reconcile();
  let client;
  pool.upgrade(
    id,
    {},
    {
      upgrade(_, c) {
        client = c;
        return true;
      },
    },
    () => true,
  );
  client.data.entry.setFreefall(false);
  client.data.entry.setFreefall(true);
  reply.resolve({ tool: "leave" });
  await leaving;
  expect(s.stopped).toBeUndefined();
  s.freefall.close();
});

test("a stopped desktop cannot accept a late handoff", async () => {
  const handoff = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const { pool } = await provisioned(async (_, path) => {
    if (path !== "handoff") return configured;
    waiting.resolve();
    return handoff.promise;
  });
  const check = pool.reconcile();
  await waiting.promise;
  const stopping = pool.stop(id);
  handoff.resolve({ ready: true });
  await Promise.all([check, stopping]);
  expect(pool.agent(id)).toBeUndefined();
  expect(pool.state(id)).toBe("stopped");
});

test("one rejected pod never invalidates another meeting's ready desktop", async () => {
  const pods = [];
  const pool = desktopPool(
    {
      list: async () => pods,
      create: async (pod) => {
        if (pods.length) throw Error("quota");
        pod.status = {
          podIP: "10.244.0.12",
          conditions: [{ type: "Ready", status: "True" }],
        };
        pods.push(pod);
      },
    },
    "image",
    () => ({ active: true }),
    Date.now,
    async () => ({ display: "ready" }),
  );
  await pool.start(id, true);
  await pool.start("other", true);
  expect(pool.state(id)).toBe("ready");
  expect(pool.state("other")).toBe("error");
  await pool.reconcile();
  expect(pool.state(id)).toBe("ready");
});
