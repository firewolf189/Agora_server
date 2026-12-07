import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { attachComputer } from "../src/computers.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { connectDaemonSocket } from "./daemonClient.js";
import { adminToken, withAdminAuth } from "./authHelper.js";

let authToken = null;

async function setup(t, options = {}) {
  const app = createApp({
    dbPath: ":memory:",
    publicUrl: "http://127.0.0.1:8787",
    agentOperationTimeoutMs: 200,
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

async function request(base, path, { method = "GET", body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: withAdminAuth(authToken, body === undefined ? {} : { "Content-Type": "application/json" }),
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

async function createAgent(base, name = "lifecycle-agent") {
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
  assert.equal(app.hub.snapshot().agents.find((item) => item.id === agent.id).lifecycleState, "running");
  return frame;
}

test("start and stop complete only after matching daemon receipts", async (t) => {
  const { app, base } = await setup(t);
  const agent = await createAgent(base);
  const daemon = await connectReady(app);
  try {
    let startSettled = false;
    const starting = request(base, `/api/agents/${agent.id}/start`, { method: "POST", body: {} })
      .then((response) => { startSettled = true; return response; });
    const start = await eventually(() => daemon.frames.find((frame) =>
      frame.type === "agent:start" && frame.agentId === agent.id));
    daemon.send({ type: "agent:status", agentId: agent.id, status: "active", launchId: "stale-launch" });
    await delay(40);
    assert.equal(startSettled, false);
    assert.equal(app.hub.snapshot().agents.find((item) => item.id === agent.id).lifecycleState, "starting");

    daemon.send({ type: "agent:status", agentId: agent.id, status: "active", launchId: start.launchId });
    const started = await starting;
    assert.equal(started.body.ok, true);
    assert.equal(started.body.agent.started, true);
    assert.equal(started.body.agent.lifecycleState, "running");
    assert.equal(started.body.operation.launchId, start.launchId);

    let stopSettled = false;
    const stopping = request(base, `/api/agents/${agent.id}/stop`, { method: "POST", body: {} })
      .then((response) => { stopSettled = true; return response; });
    await eventually(() => daemon.frames.find((frame) => frame.type === "agent:stop" && frame.agentId === agent.id));
    daemon.send({ type: "agent:status", agentId: agent.id, status: "inactive", launchId: "other-launch" });
    await delay(40);
    assert.equal(stopSettled, false);
    assert.equal(app.hub.snapshot().agents.find((item) => item.id === agent.id).lifecycleState, "stopping");

    daemon.send({ type: "agent:status", agentId: agent.id, status: "inactive", launchId: start.launchId });
    const stopped = await stopping;
    assert.equal(stopped.body.ok, true);
    assert.equal(stopped.body.agent.started, false);
    assert.equal(stopped.body.agent.lifecycleState, "stopped");
  } finally {
    await daemon.close();
  }
});

test("startup failures retain daemon details and timed-out launches stay stale", async (t) => {
  const { app, base } = await setup(t, { agentOperationTimeoutMs: 50 });
  const agent = await createAgent(base);
  const daemon = await connectReady(app);
  try {
    const rejectedRequest = request(base, `/api/agents/${agent.id}/start`, { method: "POST", body: {} });
    const rejectedLaunch = await eventually(() => daemon.frames.find((frame) =>
      frame.type === "agent:start" && frame.agentId === agent.id));
    daemon.send({
      type: "agent:status",
      agentId: agent.id,
      status: "inactive",
      launchId: rejectedLaunch.launchId,
    });
    const rejected = await rejectedRequest;
    assert.equal(rejected.body.ok, false);
    assert.equal(rejected.body.agent.lifecycleState, "start_failed");
    assert.equal(rejected.body.operation.error, "start_rejected");
    daemon.send({
      type: "agent:activity",
      agentId: agent.id,
      launchId: rejectedLaunch.launchId,
      detailKind: "runtime_unavailable",
      detail: "Kimi Code 尚未完成登录配置",
    });
    await eventually(() => app.hub.snapshot().agents.find((item) => item.id === agent.id)
      .error === "Kimi Code 尚未完成登录配置");

    const timeoutRequest = request(base, `/api/agents/${agent.id}/start`, { method: "POST", body: {} });
    const launches = await eventually(() => {
      const frames = daemon.frames.filter((frame) => frame.type === "agent:start" && frame.agentId === agent.id);
      return frames.length === 2 ? frames : null;
    });
    const timedOut = await timeoutRequest;
    assert.equal(timedOut.body.ok, false);
    assert.equal(timedOut.body.operation.error, "start_timeout");
    assert.equal(timedOut.body.agent.lifecycleState, "start_failed");
    daemon.send({
      type: "agent:status",
      agentId: agent.id,
      status: "active",
      launchId: launches[1].launchId,
    });
    await delay(30);
    const state = app.hub.snapshot().agents.find((item) => item.id === agent.id);
    assert.equal(state.started, false);
    assert.equal(state.lifecycleState, "start_failed");
  } finally {
    await daemon.close();
  }
});

test("save and restart persists new configuration when the new launch fails", async (t) => {
  const { app, base } = await setup(t);
  const agent = await createAgent(base);
  const daemon = await connectReady(app);
  try {
    const firstLaunch = await startAndAcknowledge(base, app, daemon, agent);
    const renamed = await request(base, `/api/agents/${agent.id}`, {
      method: "PATCH",
      body: { displayName: "仅修改展示名" },
    });
    assert.equal(renamed.body.restartRequired, false);
    assert.equal(daemon.frames.some((frame) => frame.type === "agent:stop"), false);

    const restarting = request(base, `/api/agents/${agent.id}`, {
      method: "PATCH",
      body: { description: "保存后的新职责", restart: true },
    });
    await eventually(() => daemon.frames.find((frame) => frame.type === "agent:stop" && frame.agentId === agent.id));
    assert.equal(app.db.prepare("SELECT description FROM member WHERE id=?").get(agent.id).description, "保存后的新职责");
    daemon.send({
      type: "agent:status",
      agentId: agent.id,
      status: "inactive",
      launchId: firstLaunch.launchId,
    });
    const secondLaunch = await eventually(() => daemon.frames.find((frame) =>
      frame.type === "agent:start" && frame.agentId === agent.id && frame.launchId !== firstLaunch.launchId));
    assert.equal(secondLaunch.config.description, "保存后的新职责");
    daemon.send({
      type: "agent:status",
      agentId: agent.id,
      status: "inactive",
      launchId: secondLaunch.launchId,
    });
    const restarted = await restarting;
    assert.equal(restarted.status, 200);
    assert.equal(restarted.body.ok, false);
    assert.equal(restarted.body.configSaved, true);
    assert.equal(restarted.body.restartRequired, true);
    assert.equal(restarted.body.agent.description, "保存后的新职责");
    assert.equal(restarted.body.agent.lifecycleState, "start_failed");
    assert.equal(app.db.prepare("SELECT description FROM member WHERE id=?").get(agent.id).description, "保存后的新职责");
  } finally {
    await daemon.close();
  }
});

test("machine migration acknowledges the old stop before saving and launching remotely", async (t) => {
  const { app, base } = await setup(t);
  const remote = attachComputer(app.db, "remote-lifecycle");
  const localDaemon = await connectReady(app);
  const remoteDaemon = await connectReady(app, remote.apiKey);
  const agent = await createAgent(base);
  try {
    const localLaunch = await startAndAcknowledge(base, app, localDaemon, agent);
    const migrating = request(base, `/api/agents/${agent.id}`, {
      method: "PATCH",
      body: { computerId: remote.computer.id, restart: true },
    });
    await eventually(() => localDaemon.frames.find((frame) => frame.type === "agent:stop" && frame.agentId === agent.id));
    await delay(30);
    assert.equal(app.db.prepare("SELECT computer_id FROM member WHERE id=?").get(agent.id).computer_id, config.machineId);
    assert.equal(remoteDaemon.frames.some((frame) => frame.type === "agent:start"), false);
    localDaemon.send({
      type: "agent:status",
      agentId: agent.id,
      status: "inactive",
      launchId: localLaunch.launchId,
    });
    const remoteLaunch = await eventually(() => remoteDaemon.frames.find((frame) =>
      frame.type === "agent:start" && frame.agentId === agent.id));
    assert.equal(app.db.prepare("SELECT computer_id FROM member WHERE id=?").get(agent.id).computer_id, remote.computer.id);
    remoteDaemon.send({
      type: "agent:status",
      agentId: agent.id,
      status: "active",
      launchId: remoteLaunch.launchId,
    });
    const migrated = await migrating;
    assert.equal(migrated.body.ok, true);
    assert.equal(migrated.body.configSaved, true);
    assert.equal(migrated.body.agent.computerId, remote.computer.id);
    assert.equal(migrated.body.agent.lifecycleState, "running");
  } finally {
    await localDaemon.close();
    await remoteDaemon.close();
  }
});

test("daemon disconnection fails an in-flight stop without claiming a stopped process", async (t) => {
  const { app, base } = await setup(t);
  const agent = await createAgent(base);
  const daemon = await connectReady(app);
  await startAndAcknowledge(base, app, daemon, agent);
  const stopping = request(base, `/api/agents/${agent.id}/stop`, { method: "POST", body: {} });
  await eventually(() => daemon.frames.find((frame) => frame.type === "agent:stop" && frame.agentId === agent.id));
  await daemon.close();
  const stopped = await stopping;
  assert.equal(stopped.body.ok, false);
  assert.equal(stopped.body.operation.error, "machine_disconnected");
  assert.equal(stopped.body.agent.lifecycleState, "stop_failed");
  assert.equal(stopped.body.agent.started, true);
});
