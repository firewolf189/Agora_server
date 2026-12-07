// P0 回归：stop 运行集短路结算 / ready 对账补减 / force 强制删除 / 操作监控端点。
// 背景：daemon 无进程时 stop 静默 return 不发 inactive 回执，服务端若只等回执
// 会干等 agentOperationTimeoutMs 后 stop_timeout → DELETE 409 卡住。
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { connectDaemonSocket } from "./daemonClient.js";
import { adminToken, withAdminAuth } from "./authHelper.js";

let authToken = null;

async function setup(t, options = {}) {
  const app = createApp({
    dbPath: ":memory:",
    publicUrl: "http://127.0.0.1:8787",
    agentOperationTimeoutMs: 500,
    ...options,
  });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  authToken = adminToken(app);
  app.db.prepare("UPDATE computer SET runtimes_json=? WHERE id=?")
    .run(JSON.stringify(["builtin", "kimi-sdk", "codex", "pi"]), config.machineId);
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function request(base, path, { method = "GET", body, token = authToken } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: withAdminAuth(token, body === undefined ? {} : { "Content-Type": "application/json" }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function eventually(check, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  throw new Error("condition was not met before timeout");
}

async function connectReady(app, apiKey = config.computerApiKey) {
  const daemon = await connectDaemonSocket(app, apiKey);
  await eventually(() => daemon.frames.find((frame) => frame.type === "machine:context"));
  daemon.send({
    type: "ready",
    runtimes: ["builtin", "kimi-sdk", "codex", "pi"],
    runningAgents: [],
  });
  const machineId = daemon.frames.find((frame) => frame.type === "machine:context").machineId;
  await eventually(() => app.hub.snapshot().computers.find((computer) => computer.id === machineId)?.ready);
  return daemon;
}

async function createAgent(base, name = "reconcile-agent") {
  const response = await request(base, "/api/agents", {
    method: "POST",
    body: {
      name,
      description: "初始职责",
      computerId: config.machineId,
      runtime: "pi",
      model: "initial-model",
    },
  });
  assert.equal(response.status, 201);
  return response.body.agent;
}

async function startAndAcknowledge(base, app, daemon, agent) {
  const pending = request(base, `/api/agents/${agent.id}/start`, { method: "POST", body: {} });
  const frame = await eventually(() => daemon.frames.find((item) =>
    item.type === "agent:start" && item.agentId === agent.id));
  daemon.send({ type: "agent:status", agentId: agent.id, status: "active", launchId: frame.launchId });
  const response = await pending;
  assert.equal(response.body.ok, true);
  return frame;
}

test("stop settles immediately when the daemon running set lacks the agent", async (t) => {
  // start 已送达但 daemon 从未回 active（进程未拉起/静默失败）：运行集不含该
  // agent，stop 不应干等回执到 stop_timeout，而应立即按停止成功结算。
  const { app, base } = await setup(t, { agentOperationTimeoutMs: 2_000 });
  const agent = await createAgent(base);
  const daemon = await connectReady(app);
  try {
    const starting = request(base, `/api/agents/${agent.id}/start`, { method: "POST", body: {} });
    await eventually(() => daemon.frames.find((frame) =>
      frame.type === "agent:start" && frame.agentId === agent.id));
    const began = Date.now();
    const stopped = await request(base, `/api/agents/${agent.id}/stop`, { method: "POST", body: {} });
    const elapsed = Date.now() - began;
    assert.equal(stopped.status, 200);
    assert.equal(stopped.body.ok, true);
    assert.equal(stopped.body.agent.lifecycleState, "stopped");
    assert.equal(stopped.body.operation.error, null);
    assert.ok(elapsed < 1_000, `stop should short-circuit, took ${elapsed}ms`);
    assert.ok(daemon.frames.some((frame) => frame.type === "agent:stop" && frame.agentId === agent.id));
    const superseded = await starting;
    assert.equal(superseded.body.ok, false);
  } finally {
    await daemon.close();
  }
});

test("DELETE completes immediately for an unacknowledged start via running-set short circuit", async (t) => {
  const { app, base } = await setup(t, { agentOperationTimeoutMs: 2_000 });
  const agent = await createAgent(base);
  const daemon = await connectReady(app);
  try {
    const starting = request(base, `/api/agents/${agent.id}/start`, { method: "POST", body: {} });
    await eventually(() => daemon.frames.find((frame) =>
      frame.type === "agent:start" && frame.agentId === agent.id));
    const began = Date.now();
    const deleted = await request(base, `/api/agents/${agent.id}`, { method: "DELETE" });
    const elapsed = Date.now() - began;
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.deleted, true);
    assert.ok(elapsed < 1_000, `delete should short-circuit, took ${elapsed}ms`);
    assert.ok(app.db.prepare("SELECT deleted_at FROM member WHERE id=?").get(agent.id).deleted_at);
    await starting;
  } finally {
    await daemon.close();
  }
});

test("ready reconcile clears stale persisted active state missing from the running set", async (t) => {
  const { app, base } = await setup(t);
  const agent = await createAgent(base);
  const daemon = await connectReady(app);
  await startAndAcknowledge(base, app, daemon, agent);
  await daemon.close();
  // 模拟状态脱节：库里仍 active，但 daemon 重连后运行集为空（进程已不在）。
  app.db.prepare("UPDATE member SET status='active' WHERE id=?").run(agent.id);
  const reconnected = await connectReady(app);
  try {
    await eventually(() =>
      app.db.prepare("SELECT status FROM member WHERE id=?").get(agent.id).status === "inactive");
    const view = app.hub.snapshot().agents.find((item) => item.id === agent.id);
    assert.equal(view.started, false);
    const machine = app.hub.snapshot().computers.find((computer) => computer.id === config.machineId);
    assert.deepEqual(machine.runningAgents, []);
    // 脱节纠正后删除不再触发 stop 等待，直接成功。
    const deleted = await request(base, `/api/agents/${agent.id}`, { method: "DELETE" });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.deleted, true);
  } finally {
    await reconnected.close();
  }
});

test("force delete bypasses a missing stop acknowledgement with an explicit warning", async (t) => {
  const { app, base } = await setup(t);
  const agent = await createAgent(base);
  const daemon = await connectReady(app);
  try {
    await startAndAcknowledge(base, app, daemon, agent);
    // daemon 收到 stop 但不回 inactive（模拟无进程静默 return / 状态脱节）。
    const blocked = await request(base, `/api/agents/${agent.id}`, { method: "DELETE" });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "agent_stop_required");
    assert.match(blocked.body.message, /force=true/);

    const began = Date.now();
    const forced = await request(base, `/api/agents/${agent.id}?force=true`, { method: "DELETE" });
    const elapsed = Date.now() - began;
    assert.equal(forced.status, 200);
    assert.equal(forced.body.deleted, true);
    assert.equal(forced.body.forced, true);
    assert.equal(forced.body.stopResult.state, "forced");
    assert.match(forced.body.warning, /may still be running/);
    assert.ok(elapsed < 300, `force delete should not wait for the receipt, took ${elapsed}ms`);
    assert.ok(app.db.prepare("SELECT deleted_at FROM member WHERE id=?").get(agent.id).deleted_at);
  } finally {
    await daemon.close();
  }
});

test("debug operations endpoint is admin-only and reports pending operations and running sets", async (t) => {
  const { app, base } = await setup(t);
  const unauthenticated = await fetch(`${base}/api/debug/operations`);
  assert.equal(unauthenticated.status, 401);

  const registered = await request(base, "/api/auth/register", {
    method: "POST",
    body: { email: "member@debug.test", password: "password123", displayName: "Member", acceptedTerms: true },
    token: null,
  });
  assert.equal(registered.status, 201);
  const forbidden = await request(base, "/api/debug/operations", { token: registered.body.token });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, "admin_required");

  const agent = await createAgent(base);
  const daemon = await connectReady(app);
  try {
    const idle = await request(base, "/api/debug/operations");
    assert.equal(idle.status, 200);
    assert.equal(idle.body.ok, true);
    assert.deepEqual(idle.body.operations, []);
    const idleMachine = idle.body.machines.find((machine) => machine.id === config.machineId);
    assert.deepEqual(idleMachine.runningAgents, []);

    await startAndAcknowledge(base, app, daemon, agent);
    const running = await request(base, "/api/debug/operations");
    const machine = running.body.machines.find((item) => item.id === config.machineId);
    assert.deepEqual(machine.runningAgents, [agent.id]);

    // 挂起的 stop（daemon 不回执）应出现在 operations 中，带已等待时长。
    const stopping = request(base, `/api/agents/${agent.id}/stop`, { method: "POST", body: {} });
    await eventually(() => daemon.frames.find((frame) => frame.type === "agent:stop" && frame.agentId === agent.id));
    const pending = await request(base, "/api/debug/operations");
    const operation = pending.body.operations.find((item) => item.agentId === agent.id);
    assert.ok(operation, "pending stop should be listed");
    assert.equal(operation.operationType, "stop");
    assert.equal(operation.lifecycleState, "stopping");
    assert.equal(typeof operation.elapsedMs, "number");
    daemon.send({ type: "agent:status", agentId: agent.id, status: "inactive" });
    const settled = await stopping;
    assert.equal(settled.body.ok, true);
    const after = await request(base, "/api/debug/operations");
    assert.deepEqual(after.body.operations, []);
  } finally {
    await daemon.close();
  }
});