import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { addChannelMember, createChannel, createThread, removeChannelMember } from "../src/channels.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { getMemberById, mintAgentToken, upsertMember } from "../src/members.js";
import { appendMessage } from "../src/messages.js";
import { connectDaemonSocket } from "./daemonClient.js";
import { adminToken, withAdminAuth } from "./authHelper.js";

let authToken = null;

// The pause-and-settle contract: an explicit awaitHuman declaration holds the
// whole message (never drops it), a plain @human stays a non-blocking FYI, a
// human reply releases the down-family in seq order by reusing the original
// decision rows, and human-directed cc's never count as owed receipts.
const MINUTE = 60_000;

function appOptions(options = {}) {
  return {
    dbPath: ":memory:",
    publicUrl: "http://127.0.0.1:8787",
    agentOperationTimeoutMs: 500,
    activityBoardRefreshMs: 600_000,
    routerMode: "jev",
    jevClient: { classify: async () => ({ accepted: false, reason: "none" }) },
    maxAgentHops: 8,
    ...options,
  };
}

async function setup(t, options = {}) {
  const app = createApp(appOptions(options));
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

async function eventually(check, timeout = 3_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  throw new Error("condition was not met before timeout");
}

async function createAgent(base, name) {
  const response = await request(base, "/api/agents", {
    method: "POST",
    body: { name, description: "职责", computerId: config.machineId, runtime: "builtin", model: "m" },
  });
  assert.equal(response.status, 201);
  return response.body.agent;
}

async function connectReady(app) {
  const daemon = await connectDaemonSocket(app, config.computerApiKey);
  await eventually(() => daemon.frames.find((frame) => frame.type === "machine:context"));
  daemon.send({ type: "ready", runtimes: ["builtin", "codex", "pi"], runningAgents: [] });
  const machineId = daemon.frames.find((frame) => frame.type === "machine:context").machineId;
  await eventually(() => app.hub.snapshot().computers.find((item) => item.id === machineId)?.ready);
  return daemon;
}

async function startAgent(base, daemon, agent) {
  const pending = request(base, `/api/agents/${agent.id}/start`, { method: "POST", body: {} });
  const frame = await eventually(() => daemon.frames.find((item) =>
    item.type === "agent:start" && item.agentId === agent.id));
  daemon.send({ type: "agent:status", agentId: agent.id, status: "active", launchId: frame.launchId });
  assert.equal((await pending).body.ok, true);
  return frame.launchId;
}

function minutesAgo(minutes) {
  return new Date(Date.now() - minutes * MINUTE).toISOString();
}

function backdate(app, messageId, minutes) {
  app.db.prepare("UPDATE message SET created_at=? WHERE id=?").run(minutesAgo(minutes), messageId);
}

// A delivery the agent has not consumed, written exactly like the fanout does.
function deliverPending(app, agent, channel, content, minutes = 5, sender = null) {
  const from = sender || getMemberById(app.db, config.humanId);
  const { message } = appendMessage(app.db, {
    channelId: channel.id, senderId: from.id, senderType: from.kind, content,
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

function decisionOf(app, messageId) {
  return app.db.prepare("SELECT * FROM route_decision WHERE message_id=?").get(messageId);
}

function gateOf(app, channelId) {
  return app.db.prepare("SELECT * FROM conversation_gate WHERE channel_id=?").get(channelId);
}

function viewOf(app, agentId) {
  return app.board.snapshot().agents.find((agent) => agent.id === agentId);
}

function send(base, agent, target, content, extra = {}) {
  return request(base, "/internal/agent-api/send", {
    method: "POST", agent, body: { target, content, ...extra },
  });
}

function humanReply(base, channelId, content) {
  return request(base, `/api/channels/${channelId}/messages`, { method: "POST", body: { content } });
}

async function room(base, app, names = ["gate_rd", "gate_dev"]) {
  const human = getMemberById(app.db, config.humanId);
  const agents = [];
  for (const name of names) agents.push(await createAgent(base, name));
  const channel = createChannel(app.db, {
    kind: "public", name: `闸验证${names[0]}`, memberIds: [human.id, ...agents.map((agent) => agent.id)],
  });
  return { human, channel, rd: agents[0], dev: agents[1] };
}

test("an awaitHuman declaration holds the whole message, opens a gate and shows as waiting_human", async (t) => {
  const { app, base } = await setup(t);
  const { human, channel, rd, dev } = await room(base, app);
  const daemon = await connectReady(app);
  await startAgent(base, daemon, dev);

  const invalid = await send(base, rd, channel.id, "坏声明", { awaitHuman: "yes" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_await_human");

  const sent = await send(base, rd, channel.id, `@${human.name} @gate_dev 需要拍板：方案A还是方案B`, { awaitHuman: true });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.awaitHuman, true);
  assert.equal(sent.body.routeState, "held");

  const decision = decisionOf(app, sent.body.messageId);
  assert.equal(decision.state, "held");
  assert.equal(decision.held_reason, "waiting_human");
  assert.deepEqual(JSON.parse(decision.final_agent_ids_json), [dev.id]);
  assert.match(decision.route_detail, /^waiting_human;/);
  assert.equal(gateOf(app, channel.id).gate_message_id, sent.body.messageId);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM delivery WHERE message_id=?").get(sent.body.messageId).count, 0);

  // The parked recipient reads as neutral waiting, never idle and never anomalous.
  const view = viewOf(app, dev.id);
  assert.equal(view.waitingHuman.count, 1);
  assert.equal(view.waitingHuman.items[0].messageId, sent.body.messageId);
  assert.equal(view.idle, false);
  assert.equal(view.owesReceipt, false);
  assert.deepEqual(view.signals, []);

  const payload = app.board.snapshot();
  assert.equal(payload.waitingHuman.heldCount, 1);
  assert.equal(payload.waitingHuman.gates[0].gateMessageId, sent.body.messageId);
  assert.equal(payload.waitingHuman.gates[0].heldCount, 1);
  assert.equal(payload.counts.waitingHuman, 1);
});

test("a plain @human FYI keeps delivering and never counts as an owed receipt", async (t) => {
  const { app, base } = await setup(t);
  const { human, channel, rd, dev } = await room(base, app);
  const daemon = await connectReady(app);
  await startAgent(base, daemon, dev);

  const sent = await send(base, rd, channel.id, `@${human.name} 阶段报告，cc @gate_dev 知悉即可`);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.awaitHuman, false);
  assert.equal(sent.body.routeState, "delivered");
  assert.equal(gateOf(app, channel.id), undefined);
  assert.deepEqual(pendingIds(app, dev.id), [sent.body.messageId]);

  const view = viewOf(app, dev.id);
  assert.equal(view.backlog.total, 1);
  assert.equal(view.backlog.owed, 0);
  assert.equal(view.backlog.humanDirected, 1);
  assert.equal(view.backlog.mentioned, 0);
  assert.equal(view.backlog.items[0].humanDirected, true);
  assert.equal(view.owesReceipt, false);
  assert.equal(view.idle, true);
  assert.deepEqual(view.signals, []);

  // Even an hour of human silence must not raise silence/backlog/unwoken alerts.
  backdate(app, sent.body.messageId, 60);
  const aged = viewOf(app, dev.id);
  assert.equal(aged.backlog.owed, 0);
  assert.deepEqual(aged.signals, []);
  assert.equal(aged.idle, true);
});

test("a gated scope parks later agent messages and a human reply releases them in seq order on the same decision rows", async (t) => {
  const { app, base } = await setup(t);
  const { human, channel, rd, dev } = await room(base, app);

  const first = await send(base, rd, channel.id, `@${human.name} @gate_dev 请确认方案`, { awaitHuman: true });
  const second = await send(base, rd, channel.id, "@gate_dev 补充材料，先别动");
  assert.equal(first.body.routeState, "held");
  assert.equal(second.body.routeState, "held");
  const firstDecision = decisionOf(app, first.body.messageId);
  const secondDecision = decisionOf(app, second.body.messageId);
  assert.equal(firstDecision.held_reason, "waiting_human");
  assert.equal(secondDecision.held_reason, "gate_active");
  assert.match(secondDecision.route_detail, /conversation_gated;gate_message=/);

  const reply = await humanReply(base, channel.id, "@gate_dev 按方案A执行");
  assert.equal(reply.status, 201);
  assert.equal(reply.body.gateReleased, 2);
  assert.equal(reply.body.route.state, "delivered");
  assert.equal(gateOf(app, channel.id), undefined);

  // The original rows are reused — re-fanout would be swallowed by message dedup.
  const releasedFirst = decisionOf(app, first.body.messageId);
  const releasedSecond = decisionOf(app, second.body.messageId);
  assert.equal(releasedFirst.id, firstDecision.id);
  assert.equal(releasedSecond.id, secondDecision.id);
  assert.equal(releasedFirst.state, "delivered");
  assert.equal(releasedSecond.state, "delivered");
  assert.ok(releasedFirst.released_at);
  assert.ok(releasedSecond.released_at);
  assert.match(releasedFirst.route_detail, /^released:waiting_human;/);
  assert.match(releasedSecond.route_detail, /^released:gate_active;/);
  assert.equal(releasedFirst.held_reason, "waiting_human");

  const deliveries = app.db.prepare(
    "SELECT message_id, seq FROM delivery WHERE agent_id=? ORDER BY seq",
  ).all(dev.id);
  assert.deepEqual(deliveries.map((row) => row.message_id),
    [first.body.messageId, second.body.messageId, reply.body.message.id]);
});

test("a thread reply clears only the thread gate; the parent reply clears the parent and its threads", async (t) => {
  const { app, base } = await setup(t);
  const { human, channel, rd } = await room(base, app);
  const root = appendMessage(app.db, {
    channelId: channel.id, senderId: human.id, senderType: "human", content: "任务根消息",
  }).message;
  const thread = createThread(app.db, channel.id, root.id);

  const parentAsk = await send(base, rd, channel.id, `@${human.name} @gate_dev 主频道请拍板`, { awaitHuman: true });
  const threadAsk = await send(base, rd, thread.id, `@${human.name} @gate_dev 线程里请拍板`, { awaitHuman: true });
  assert.equal(parentAsk.body.routeState, "held");
  assert.equal(threadAsk.body.routeState, "held");
  assert.ok(gateOf(app, channel.id));
  assert.ok(gateOf(app, thread.id));

  const threadReply = await humanReply(base, thread.id, "@gate_dev 线程里确认");
  assert.equal(threadReply.body.gateReleased, 1);
  assert.equal(gateOf(app, thread.id), undefined);
  assert.ok(gateOf(app, channel.id), "the parent question is still waiting");
  assert.equal(decisionOf(app, parentAsk.body.messageId).state, "held");
  assert.equal(decisionOf(app, threadAsk.body.messageId).state, "delivered");

  const parentReply = await humanReply(base, channel.id, "@gate_dev 主频道确认");
  assert.equal(parentReply.body.gateReleased, 1);
  assert.equal(gateOf(app, channel.id), undefined);
  assert.equal(decisionOf(app, parentAsk.body.messageId).state, "delivered");
});

test("release re-checks membership: a frozen recipient that left gets no delivery", async (t) => {
  const { app, base } = await setup(t);
  const { human, channel, rd, dev } = await room(base, app);
  const sent = await send(base, rd, channel.id, `@${human.name} @gate_dev 请确认`, { awaitHuman: true });
  assert.equal(sent.body.routeState, "held");
  removeChannelMember(app.db, channel.id, dev.id);

  const reply = await humanReply(base, channel.id, "@gate_rd 你自己继续");
  assert.equal(reply.body.gateReleased, 1);
  const decision = decisionOf(app, sent.body.messageId);
  assert.equal(decision.state, "no_recipient");
  assert.ok(decision.released_at);
  assert.match(decision.route_detail, /^released:waiting_human;/);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM delivery WHERE message_id=?").get(sent.body.messageId).count, 0);
});

test("release re-checks the hop budget and the override endpoint reports real outcomes", async (t) => {
  const { app, base } = await setup(t, { maxAgentHops: 2 });
  const { human, channel, rd, dev } = await room(base, app);
  const first = await send(base, rd, channel.id, `@${human.name} @gate_dev 请确认`, { awaitHuman: true });
  const second = await send(base, rd, channel.id, "@gate_dev 补充");
  const third = await send(base, rd, channel.id, "@gate_dev 再补充");
  assert.equal(first.body.routeState, "held");
  assert.equal(second.body.routeState, "held");
  assert.equal(third.body.routeState, "skipped");

  const released = await request(base, `/api/channels/${channel.id}/gate/release`, { method: "POST", body: {} });
  assert.equal(released.status, 200);
  assert.equal(released.body.gateReleased, 2);
  for (const decision of released.body.decisions) {
    assert.equal(decision.state, "skipped");
    assert.match(decision.routeDetail, /max_agent_hops_exceeded/);
  }
  assert.equal(gateOf(app, channel.id), undefined);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM delivery WHERE agent_id=?").get(dev.id).count, 0);

  const empty = await request(base, `/api/channels/${channel.id}/gate/release`, { method: "POST", body: {} });
  assert.equal(empty.body.gateReleased, 0);
});

test("a parent-channel reply settles thread owes, but a thread reply never settles the parent", async (t) => {
  const { app, base } = await setup(t);
  const human = getMemberById(app.db, config.humanId);
  const down = await createAgent(base, "gate_down");
  const up = await createAgent(base, "gate_up");
  const downChannel = createChannel(app.db, { kind: "public", name: "向下结算", memberIds: [human.id, down.id] });
  const upChannel = createChannel(app.db, { kind: "public", name: "向上不结算", memberIds: [human.id, up.id] });
  const downRoot = appendMessage(app.db, {
    channelId: downChannel.id, senderId: human.id, senderType: "human", content: "根",
  }).message;
  const upRoot = appendMessage(app.db, {
    channelId: upChannel.id, senderId: human.id, senderType: "human", content: "根",
  }).message;
  const downThread = createThread(app.db, downChannel.id, downRoot.id);
  const upThread = createThread(app.db, upChannel.id, upRoot.id);
  const daemon = await connectReady(app);
  await startAgent(base, daemon, down);
  await startAgent(base, daemon, up);

  const threadOwed = deliverPending(app, down, downThread, "线程里的活", 30);
  const parentOwed = deliverPending(app, down, downChannel, "主频道的活", 20);
  const reply = await send(base, down, downChannel.id, "主频道统一答复");
  assert.equal(reply.status, 200);
  assert.deepEqual(pendingIds(app, down.id), [], "both the parent and its thread are settled");
  assert.ok(threadOwed.id && parentOwed.id);

  const parentStillOwed = deliverPending(app, up, upChannel, "主频道没答的活", 30);
  await send(base, up, upThread.id, "只在螺纹里答复");
  assert.deepEqual(pendingIds(app, up.id), [parentStillOwed.id]);
});

test("startup reconciliation settles thread deliveries answered in the parent channel", async (t) => {
  const { app, base } = await setup(t);
  const human = getMemberById(app.db, config.humanId);
  const agent = await createAgent(base, "gate_reconcile");
  const channel = createChannel(app.db, { kind: "public", name: "对账祖先", memberIds: [human.id, agent.id] });
  const other = createChannel(app.db, { kind: "public", name: "对账无关", memberIds: [human.id, agent.id] });
  const root = appendMessage(app.db, {
    channelId: channel.id, senderId: human.id, senderType: "human", content: "根",
  }).message;
  const thread = createThread(app.db, channel.id, root.id);
  const answered = deliverPending(app, agent, thread, "线程里早就答过的活", 90);
  const untouched = deliverPending(app, agent, other, "没人管的活", 80);
  appendMessage(app.db, {
    channelId: channel.id, senderId: agent.id, senderType: "agent",
    content: "早在主频道答复过了", createdAt: minutesAgo(60),
  });
  assert.deepEqual(pendingIds(app, agent.id), [answered.id, untouched.id]);

  const daemon = await connectReady(app);
  await startAgent(base, daemon, agent);
  assert.equal(app.hub.reconcileInbox(), 1);
  assert.deepEqual(pendingIds(app, agent.id), [untouched.id]);
  assert.equal(app.hub.reconcileInbox(), 0, "reconciliation must be idempotent");
});

test("gates and held decisions survive a restart and release afterwards", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "raft-gate-"));
  const dbPath = path.join(dir, "gate.sqlite");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = createApp(appOptions({ dbPath }));
  const human = getMemberById(app.db, config.humanId);
  const rd = upsertMember(app.db, { kind: "agent", name: "gate_rd", credentialKey: mintAgentToken(1) });
  const dev = upsertMember(app.db, { kind: "agent", name: "gate_dev", credentialKey: mintAgentToken(2) });
  const channel = createChannel(app.db, { kind: "public", name: "重启闸", memberIds: [human.id, rd.id, dev.id] });
  addChannelMember(app.db, channel.id, dev.id);
  const { message } = appendMessage(app.db, {
    channelId: channel.id, senderId: rd.id, senderType: "agent",
    content: `@${human.name} @gate_dev 重启前请拍板`, awaitHuman: true,
  });
  const held = await app.fanout(message);
  assert.equal(held.decision.state, "held");
  assert.equal(app.board.snapshot().waitingHuman.heldCount, 1);
  await app.close();

  const restarted = createApp(appOptions({ dbPath }));
  t.after(() => restarted.close());
  assert.ok(gateOf(restarted, channel.id), "the gate must still be closed after a restart");
  assert.equal(decisionOf(restarted, message.id).state, "held");
  assert.equal(restarted.board.snapshot().waitingHuman.heldCount, 1);
  const released = restarted.fanout.releaseGates(channel.id);
  assert.equal(released.length, 1);
  assert.equal(released[0].decision.state, "delivered");
  assert.deepEqual(pendingIds(restarted, dev.id), [message.id]);
  assert.equal(restarted.board.snapshot().waitingHuman.heldCount, 0);
});