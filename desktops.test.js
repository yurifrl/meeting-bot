import { test, expect } from "bun:test";
import { adminAccess } from "./admin.js";
import { desktopPool } from "./desktops.js";

const origin = "https://folio.example.invalid";
const password = "an-integration-test-password-only";
const id = "7835333b-c498-4d32-9e8b-644c582c26df";
test("private page, socket and logout require the correct admin origin and session", async () => {
  const guard = adminAccess(origin, password);
  const url = origin + "/" + id + "/screen";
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
  let offline = false;
  const pods = new Map();
  const call = { active: true, admitted: true, otherParticipants: true };
  let creates = 0;
  const pool = desktopPool(
    {
      list: async () => {
        if (offline) throw Error("test API timeout");
        return [...pods.values()];
      },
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
    setOffline: (value) => (offline = value),
    advance: (ms) => (clock += ms),
    creates: () => creates,
  };
}
test("API timeouts preserve connected viewers but block new connections and respect idle expiry", async () => {
  const { pool, pods, setOffline, advance, creates } = setup();
  await pool.start(id, false);
  pods.get("folio-" + id).status = {
    podIP: "10.244.0.12",
    conditions: [{ type: "Ready", status: "True" }],
  };
  await pool.reconcile();
  let closed = false;
  const server = {
    upgrade(_req, { data }) {
      data.entry.clients.add({ close: () => (closed = true) });
      return true;
    },
  };
  const connect = () => pool.upgrade(id, {}, server, () => true);
  expect(connect()).toBeUndefined();
  setOffline(true);
  await pool.reconcile();
  expect(pool.state(id)).toBe("checking");
  expect(closed).toBe(false);
  expect(pool.credentials(id)).toBeNull();
  expect(connect().status).toBe(403);
  setOffline(false);
  await pool.reconcile();
  expect(pool.state(id)).toBe("ready");
  expect(closed).toBe(false);
  expect(creates()).toBe(1);
  setOffline(true);
  advance(91_000);
  await pool.reconcile();
  expect(closed).toBe(true);
  expect(pool.state(id)).toBe("stopped");
  setOffline(false);
  await pool.reconcile();
  expect(pods.size).toBe(0);
});

test("one isolated pod per meeting and access only when ready", async () => {
  const { pool, pods, creates } = setup();
  await Promise.all([pool.start(id, false), pool.start(id, false)]);
  await pool.reconcile();
  expect(creates()).toBe(1);
  const pod = [...pods.values()][0];
  expect(pod.spec.automountServiceAccountToken).toBe(false);
  expect(pod.spec.containers[0].env.map((v) => v.name)).toEqual([
    "FOLIO_VNC_PASSWORD",
  ]);
  expect(pool.credentials(id)).toBeNull();
  pod.status = {
    podIP: "10.244.0.12",
    conditions: [{ type: "Ready", status: "True" }],
  };
  await pool.reconcile();
  expect(pool.credentials(id).password).toHaveLength(8);
  expect(pool.credentials("unrelated")).toBeNull();
  const other = crypto.randomUUID();
  await pool.start(other, false);
  expect(pods.size).toBe(2);
  await pool.stop(id);
  expect(pool.credentials(id)).toBeNull();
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
