import test from "node:test";
import assert from "node:assert/strict";
import { createChannel } from "../src/channels.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { getMemberById } from "../src/members.js";
import { appendMessage } from "../src/messages.js";
import { connectDaemonSocket } from "./daemonClient.js";
import { adminToken, withAdminAuth, withTokenQuery } from "./authHelper.js";

let authToken = null;

// GET /events was the only path that ever cleared inbox_state, and the live
// runtimes never call it: they wake from the stdin inbox, read /history and reply
// with /send. Every delivery therefore stayed 'pending' forever, so the activity
// board reported owed receipts — and critical silence/backlog alerts — for work
// the agent had demonstrably already read and answered.
const MINUTE = 60_000;

async function setup(t) {
  const app = createApp({
    dbPath: ":memory:",
    publicUrl: "http://127.0.0.1:8787",
    agentOperationTimeoutMs: 500,
    activityBoardRefreshMs: 600_000,
    maxAgentHops: 8,
  });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  authToken = adminToken(app);
  app.db.prepare("UPDATE computer SET runtimes_json=? WHERE id=?")
    .run(JSON.stringify(["builtin", "codex", "pi"]), config.machineId);
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function request(base, path, { method = "GET", body, agent = null } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: withAdminAuth(authToken, {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...agent ? { "X-Agent-Id": agent.id } : {},
    }),
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function createAgent(base, name) {
  const response = await request(base, "/api/agents", {
    method: "POST",
    body: { name, description: "职责", computerId: config.machineId, runtime: "builtin", model: "m" },
  });
  assert.equal(response.status, 201);
  return response.body.agent;
}

function minutesAgo(minutes) {
  return new Date(Date.now() - minutes * MINUTE).toISOString();
}

function deliver(app, agent, channel, content, minutes = 5) {
  const human = getMemberById(app.db, config.humanId);
  const { message } = appendMessage(app.db, {
    channelId: channel.id, senderId: human.id, senderType: "human", content,
    createdAt: minutesAgo(minutes),
  });
  app.hub.noteMessage(message);
  app.hub.deliver(message, [getMemberById(app.db, agent.id)], {
    routeReason: "direct", mention: { all: false, names: [], ids: [], unknown: [] },
  });
  return message;
}

function pendingIds(app, agentId) {
  return app.db.prepare(
    "SELECT message_id FROM delivery WHERE agent_id=? AND inbox_state='pending' ORDER BY seq",
  ).all(agentId).map((row) => row.message_id);
}

function viewOf(app, agentId) {
  return app.board.snapshot().agents.find((agent) => agent.id === agentId);
}

async function eventually(check, timeout = 3_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition was not met before timeout");
}

async function startRunning(app, base, agent) {
  const daemon = await connectDaemonSocket(app, config.computerApiKey);
  await eventually(() => daemon.frames.find((frame) => frame.type === "machine:context"));
  daemon.send({ type: "ready", runtimes: ["builtin", "codex", "pi"], runningAgents: [] });
  const machineId = daemon.frames.find((frame) => frame.type === "machine:context").machineId;
  await eventually(() => app.hub.snapshot().computers.find((item) => item.id === machineId)?.ready);
  const pending = request(base, `/api/agents/${agent.id}/start`, { method: "POST", body: {} });
  const frame = await eventually(() => daemon.frames.find((item) =>
    item.type === "agent:start" && item.agentId === agent.id));
  daemon.send({ type: "agent:status", agentId: agent.id, status: "active", launchId: frame.launchId });
  assert.equal((await pending).body.ok, true);
  return daemon;
}

test("reading a history page settles exactly the deliveries it returned", async (t) => {
  const { app, base } = await setup(t);
  const agent = await createAgent(base, "fin_read");
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "读消费", memberIds: [human.id, agent.id],
  });
  const first = deliver(app, agent, channel, "第一条", 30);
  const second = deliver(app, agent, channel, "第二条", 20);
  const third = deliver(app, agent, channel, "第三条", 10);
  assert.deepEqual(pendingIds(app, agent.id), [first.id, second.id, third.id]);

  // A one-message page is the newest one; the older two are still unread.
  const page = await request(base, `/internal/agent-api/history?channel=%23${channel.name}&limit=1`, { agent });
  assert.equal(page.status, 200);
  assert.deepEqual(page.body.messages.map((message) => message.id), [third.id]);
  assert.deepEqual(pendingIds(app, agent.id), [first.id, second.id]);

  // The inbox the daemon wakes from must agree with the database, otherwise the
  // runtime keeps being told about work it already read.
  const inbox = await request(base, "/internal/agent-api/inbox", { agent });
  assert.equal(inbox.status, 200);
  assert.equal(inbox.body.pending_messages, 2);

  const rest = await request(base, `/internal/agent-api/history?channel=%23${channel.name}&limit=50`, { agent });
  assert.equal(rest.status, 200);
  assert.deepEqual(pendingIds(app, agent.id), []);
  const settled = await request(base, "/internal/agent-api/inbox", { agent });
  assert.equal(settled.body.pending_messages, 0);
});

test("replying in a channel is the receipt for everything delivered before it", async (t) => {
  const { app, base } = await setup(t);
  const agent = await createAgent(base, "fin_reply");
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "回执消费", memberIds: [human.id, agent.id],
  });
  const other = createChannel(app.db, {
    kind: "public", name: "别的频道", memberIds: [human.id, agent.id],
  });
  const older = deliver(app, agent, channel, "老需求", 40);
  const newer = deliver(app, agent, channel, "补充说明", 30);
  const elsewhere = deliver(app, agent, other, "另一件事", 20);
  await startRunning(app, base, agent);

  const sent = await request(base, "/internal/agent-api/send", {
    method: "POST", agent, body: { target: `#${channel.name}`, content: "收到，已处理" },
  });
  assert.equal(sent.status, 200);
  assert.deepEqual(pendingIds(app, agent.id), [elsewhere.id]);

  // Work that arrives after the reply is still owed.
  const after = deliver(app, agent, channel, "再改一版", 0);
  assert.deepEqual(pendingIds(app, agent.id), [elsewhere.id, after.id]);

  const view = viewOf(app, agent.id);
  assert.equal(view.backlog.total, 2);
  assert.equal(view.owesReceipt, true);
  assert.equal(view.backlog.byChannel.some((entry) => entry.channelId === other.id), true);
  assert.equal(older.id !== newer.id, true);
});

test("an agent that read and answered everything is idle, not silently behind", async (t) => {
  const { app, base } = await setup(t);
  const agent = await createAgent(base, "fin_settled");
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "结清验证", memberIds: [human.id, agent.id],
  });
  await startRunning(app, base, agent);
  deliver(app, agent, channel, "看一下这个", 60);

  const before = viewOf(app, agent.id);
  assert.equal(before.owesReceipt, true);
  assert.equal(before.idle, false);
  assert.ok(
    before.signals.some((signal) => signal.kind === "unwoken"),
    "an hour-old unanswered delivery is a real wake-up alert",
  );

  await request(base, `/internal/agent-api/history?channel=%23${channel.name}&limit=50`, { agent });
  const sent = await request(base, "/internal/agent-api/send", {
    method: "POST", agent, body: { target: `#${channel.name}`, content: "已看过，结论如下" },
  });
  assert.equal(sent.status, 200);

  const after = viewOf(app, agent.id);
  assert.equal(after.backlog.total, 0);
  assert.equal(after.owesReceipt, false);
  assert.equal(after.idle, true);
  assert.deepEqual(after.signals, []);
});

test("startup reconciliation settles stranded deliveries the agent already answered", async (t) => {
  const { app, base } = await setup(t);
  const agent = await createAgent(base, "fin_reconcile");
  const human = getMemberById(app.db, config.humanId);
  const answered = createChannel(app.db, {
    kind: "public", name: "已答复", memberIds: [human.id, agent.id],
  });
  const untouched = createChannel(app.db, {
    kind: "public", name: "没答复", memberIds: [human.id, agent.id],
  });
  const settled = deliver(app, agent, answered, "老需求", 90);
  const owed = deliver(app, agent, untouched, "没人管的需求", 80);
  // Written straight to the log, exactly like the sessions that ran before the
  // consumption hooks existed: a real reply, but no inbox bookkeeping.
  appendMessage(app.db, {
    channelId: answered.id, senderId: agent.id, senderType: "agent",
    content: "早就答复过了", createdAt: minutesAgo(60),
  });
  assert.deepEqual(pendingIds(app, agent.id), [settled.id, owed.id]);
  await startRunning(app, base, agent);

  assert.equal(app.hub.reconcileInbox(), 1);
  assert.deepEqual(pendingIds(app, agent.id), [owed.id]);
  assert.equal(app.hub.reconcileInbox(), 0, "reconciliation must be idempotent");

  const view = viewOf(app, agent.id);
  assert.equal(view.backlog.total, 1);
  assert.deepEqual(view.backlog.byChannel.map((entry) => entry.channelId), [untouched.id]);
});