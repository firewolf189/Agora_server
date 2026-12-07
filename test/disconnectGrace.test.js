import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { getMemberByName, upsertMember } from "../src/members.js";
import { connectDaemonSocket } from "./daemonClient.js";
import { adminToken } from "./authHelper.js";

let authToken = null;

async function setup(t, options = {}) {
  const app = createApp({
    dbPath: ":memory:",
    publicUrl: "http://127.0.0.1:8787",
    agentOperationTimeoutMs: 300,
    disconnectGraceMs: 150,
    ...options,
  });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  authToken = adminToken(app);
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function request(base, route, { method = "GET", body } = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      Authorization: `Bearer ${authToken}`,
    },
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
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

async function connectDaemon(app, runningAgents) {
  const ws = await connectDaemonSocket(app, config.computerApiKey);
  const { frames } = ws;
  await eventually(() => frames.find((frame) => frame.type === "machine:context"));
  ws.send({ type: "ready", runningAgents, runtimes: ["codex"] });
  await eventually(() => app.hub.snapshot().computers.some((computer) => computer.ready
    && computer.id === frames.find((frame) => frame.type === "machine:context").machineId));
  return { ws, frames };
}

function agentView(app, agentId) {
  return app.hub.snapshot().agents.find((item) => item.id === agentId);
}

test("brief disconnect within grace keeps running state; reconnect reconciles without a flip", async (t) => {
  const { app } = await setup(t);
  const agent = getMemberByName(app.db, "coder");
  const first = await connectDaemon(app, [agent.id]);
  assert.equal(agentView(app, agent.id).lifecycleState, "running");

  await first.ws.close();
  // 宽限期内：连接没了，但生命周期不翻转（进程可能还活着，只是休眠/断网）。
  await delay(30);
  assert.equal(agentView(app, agent.id).lifecycleState, "running");
  assert.equal(agentView(app, agent.id).started, true);

  const second = await connectDaemon(app, [agent.id]);
  assert.equal(agentView(app, agent.id).lifecycleState, "running");
  // 宽限定时器已被重连撤销：到期后也不会再翻。
  await delay(200);
  assert.equal(agentView(app, agent.id).lifecycleState, "running");
  assert.equal(agentView(app, agent.id).started, true);
  await second.ws.close();
});

test("grace expiry with machine still offline settles to machine_offline, not start_failed", async (t) => {
  const { app } = await setup(t);
  const agent = getMemberByName(app.db, "coder");
  const daemon = await connectDaemon(app, [agent.id]);
  await daemon.ws.close();
  await eventually(() => agentView(app, agent.id).lifecycleState === "machine_offline");
  const view = agentView(app, agent.id);
  assert.equal(view.started, false);
  assert.equal(view.error, "machine_disconnected");
  assert.equal(app.db.prepare("SELECT status FROM member WHERE id=?").get(agent.id).status, "inactive");
});

test("reconnect whose running set omits the agent reconciles to stopped and cancels grace", async (t) => {
  const { app } = await setup(t);
  const agent = getMemberByName(app.db, "coder");
  const first = await connectDaemon(app, [agent.id]);
  await first.ws.close();
  // daemon 权威运行集不含它：真实停跑，立即对账为 stopped（不是 machine_offline）。
  const second = await connectDaemon(app, []);
  assert.equal(agentView(app, agent.id).lifecycleState, "stopped");
  assert.equal(agentView(app, agent.id).error, null);
  await delay(200);
  assert.equal(agentView(app, agent.id).lifecycleState, "stopped");
  await second.ws.close();
});

test("start while machine offline yields machine_offline and recovers on reconnect", async (t) => {
  const { app, base } = await setup(t);
  const agent = getMemberByName(app.db, "coder");
  const started = await request(base, `/api/agents/${agent.id}/start`, { method: "POST", body: {} });
  assert.equal(started.body.ok, false);
  assert.equal(started.body.operation.error, "machine_unavailable");
  assert.equal(started.body.agent.lifecycleState, "machine_offline");
  assert.notEqual(started.body.agent.lifecycleState, "start_failed");

  // 离线态 stop 直接结算，不派发不超时。
  const stopped = await request(base, `/api/agents/${agent.id}/stop`, { method: "POST", body: {} });
  assert.equal(stopped.body.ok, true);
  assert.equal(stopped.body.sent, false);

  // 机器回来后正常启动。
  const daemon = await connectDaemon(app, []);
  const pending = request(base, `/api/agents/${agent.id}/start`, { method: "POST", body: {} });
  const frame = await eventually(() => daemon.frames.find((item) =>
    item.type === "agent:start" && item.agentId === agent.id));
  daemon.ws.send({ type: "agent:status", agentId: agent.id, status: "active", launchId: frame.launchId });
  const response = await pending;
  assert.equal(response.body.ok, true);
  assert.equal(response.body.agent.lifecycleState, "running");
  await daemon.ws.close();
});

test("agent:consumed receipt drains pending delivery; ack alone does not; reconnect stops replaying", async (t) => {
  const { app, base } = await setup(t);
  const agent = getMemberByName(app.db, "coder");
  const posted = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: { content: "@coder read me via the local bridge" },
  });
  const deliveryId = posted.body.fanout[0].deliveryId;
  const messageId = app.db.prepare("SELECT message_id FROM delivery WHERE id=?").get(deliveryId).message_id;
  assert.equal(posted.body.fanout[0].sent, false);

  const first = await connectDaemon(app, [agent.id]);
  const replayed = await eventually(() => first.frames.find((frame) => frame.type === "agent:deliver"));
  assert.equal(replayed.deliveryId, deliveryId);

  // ack 只证明传输送达，不结算消费。
  first.ws.send({ type: "agent:deliver:ack", agentId: agent.id, seq: replayed.seq, deliveryId });
  await eventually(() => app.db.prepare(
    "SELECT 1 AS ok FROM delivery WHERE id=? AND state='acked'",
  ).get(deliveryId));
  assert.equal(app.db.prepare("SELECT inbox_state FROM delivery WHERE id=?").get(deliveryId).inbox_state, "pending");

  // daemon 本地桥消费后补报回执 → drained。
  first.ws.send({ type: "agent:consumed", agentId: agent.id, deliveryIds: [deliveryId], messageIds: [messageId] });
  await eventually(() => app.db.prepare(
    "SELECT 1 AS ok FROM delivery WHERE id=? AND inbox_state='drained'",
  ).get(deliveryId));
  await first.ws.close();

  // 重连不再重投已消费消息。
  const second = await connectDaemon(app, [agent.id]);
  await delay(100);
  assert.equal(second.frames.filter((frame) => frame.type === "agent:deliver").length, 0);
  await second.ws.close();
});

test("agent:consumed with only messageIds drains matching pending deliveries", async (t) => {
  const { app, base } = await setup(t);
  const agent = getMemberByName(app.db, "coder");
  const posted = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: { content: "@coder settle by message id" },
  });
  const deliveryId = posted.body.fanout[0].deliveryId;
  const messageId = app.db.prepare("SELECT message_id FROM delivery WHERE id=?").get(deliveryId).message_id;
  const daemon = await connectDaemon(app, [agent.id]);
  await eventually(() => daemon.frames.find((frame) => frame.type === "agent:deliver"));
  daemon.ws.send({ type: "agent:consumed", agentId: agent.id, messageIds: [messageId] });
  await eventually(() => app.db.prepare(
    "SELECT 1 AS ok FROM delivery WHERE id=? AND inbox_state='drained'",
  ).get(deliveryId));
  await daemon.ws.close();
});

test("agent:consumed cannot drain another agent's delivery", async (t) => {
  const { app, base } = await setup(t);
  const agent = getMemberByName(app.db, "coder");
  const other = upsertMember(app.db, {
    name: "reviewer", kind: "agent", computerId: config.machineId, runtime: "codex",
  });
  const posted = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: { content: "@coder cross-agent guard" },
  });
  const deliveryId = posted.body.fanout[0].deliveryId;
  const daemon = await connectDaemon(app, [agent.id, other.id]);
  await eventually(() => daemon.frames.find((frame) => frame.type === "agent:deliver"));
  // reviewer 与这条投递无归属关系：伪造回执不得结算。
  daemon.ws.send({ type: "agent:consumed", agentId: other.id, deliveryIds: [deliveryId] });
  await delay(80);
  assert.equal(app.db.prepare("SELECT inbox_state FROM delivery WHERE id=?").get(deliveryId).inbox_state, "pending");
  await daemon.ws.close();
});