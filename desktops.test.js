import { test, expect } from "bun:test";
import { adminAccess } from "./admin.js";
import { desktopPool } from "./desktops.js";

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

function setup() {
  let clock = 0;
  const pods = new Map();
  const call = { active: true, admitted: true, otherParticipants: true };
  let creates = 0;
  const pool = desktopPool(
    {
      list: async () => [...pods.values()],
      create: async (pod) => {
        creates++;
        pods.set(pod.metadata.name, pod);
      },
      remove: async (pod) => pods.delete(pod.metadata.name),
    },
    "test-image",
    () => call,
    () => clock,
  );
  return {
    pool,
    call,
    pods,
    advance: (ms) => (clock += ms),
    creates: () => creates,
  };
}
test("one isolated pod per meeting and access only when ready", async () => {
  const { pool, pods, creates } = setup();
  await Promise.all([pool.start(id, false), pool.start(id, false)]);
  await pool.reconcile();
  expect(creates()).toBe(1);
  const pod = [...pods.values()][0];
  expect(pod.spec.automountServiceAccountToken).toBe(false);
  const container = pod.spec.containers[0];
  expect(container.env).toEqual([
    { name: "FOLIO_DESKTOP_KEY", value: expect.any(String) },
  ]);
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
