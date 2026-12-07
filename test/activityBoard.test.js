import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { createChannel } from "../src/channels.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { getMemberById } from "../src/members.js";
import { appendMessage } from "../src/messages.js";
import { connectDaemonSocket } from "./daemonClient.js";
import { adminToken, withAdminAuth, withTokenQuery } from "./authHelper.js";

const MINUTE = 60_000;
let authToken = null;

async function setup(t, options = {}) {
  const app = createApp({
    dbPath: ":memory:",
    publicUrl: "http://127.0.0.1:8787",
    agentOperationTimeoutMs: 500,
    // The board is driven explicitly by the tests; the background timer must not
    // race the assertions.
    activityBoardRefreshMs: 600_000,
    ...options,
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

async function request(base, path, { method = "GET", body, headers = {}, agent = null } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...agent ? { "X-Agent-Id": agent.id } : {},
      ...withAdminAuth(authToken, headers),
    },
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

async function connectReady(app) {
  const daemon = await connectDaemonSocket(app, config.computerApiKey);
  await eventually(() => daemon.frames.find((frame) => frame.type === "machine:context"));
  daemon.send({ type: "ready", runtimes: ["builtin", "codex", "pi"], runningAgents: [] });
  const machineId = daemon.frames.find((frame) => frame.type === "machine:context").machineId;
  await eventually(() => app.hub.snapshot().computers.find((item) => item.id === machineId)?.ready);
  return daemon;
}

async function createAgent(base, name) {
  const response = await request(base, "/api/agents", {
    method: "POST",
    body: { name, description: "职责", computerId: config.machineId, runtime: "builtin", model: "m" },
  });
  assert.equal(response.status, 201);
  return response.body.agent;
}

async function startAgent(base, daemon, agent) {
  const pending = request(base, `/api/agents/${agent.id}/start`, { method: "POST", body: {} });
  const frame = await eventually(() => daemon.frames.find((item) =>
    item.type === "agent:start" && item.agentId === agent.id));
  daemon.send({ type: "agent:status", agentId: agent.id, status: "active", launchId: frame.launchId });
  const response = await pending;
  assert.equal(response.body.ok, true);
  return frame.launchId;
}

function runtimeOf(app, agentId) {
  return app.hub.snapshot().agents.find((agent) => agent.id === agentId);
}

async function awaitFrames(app, agentId, count) {
  await eventually(() => (runtimeOf(app, agentId)?.activityLog?.length || 0) >= count);
}

function sendTool(daemon, agentId, launchId, { seq, at, toolName, target }) {
  daemon.send({
    type: "agent:activity",
    agentId,
    activityKind: "tool",
    detail: "Tool started",
    detailKind: "tool_started",
    launchId,
    clientSeq: seq,
    observedAtMs: at,
    isHeartbeat: false,
    entries: [{
      kind: "tool_start",
      toolName,
      toolInput: target,
      activity: "tool",
      detail: "Tool started",
      detailKind: "tool_started",
    }],
  });
}

function sendHeartbeat(daemon, agentId, launchId, seq, at) {
  daemon.send({
    type: "agent:activity",
    agentId,
    detail: "Tool finished",
    detailKind: "tool_end",
    launchId,
    clientSeq: seq,
    observedAtMs: at,
    isHeartbeat: true,
  });
}

function minutesAgo(minutes) {
  return new Date(Date.now() - minutes * MINUTE).toISOString();
}

function backdate(app, messageId, minutes) {
  app.db.prepare("UPDATE message SET created_at=? WHERE id=?").run(minutesAgo(minutes), messageId);
}

// A delivery that the agent has not consumed. This is the precondition for every
// "you owe the room a receipt" signal: without it an agent is simply idle.
function deliverPending(app, agent, channel, content, minutes = 1, mentionIds = []) {
  const human = getMemberById(app.db, config.humanId);
  const { message } = appendMessage(app.db, {
    channelId: channel.id,
    senderId: human.id,
    senderType: "human",
    content,
    ...mentionIds.length ? { mentionIds } : {},
    createdAt: minutesAgo(minutes),
  });
  app.hub.noteMessage(message);
  app.hub.deliver(message, [getMemberById(app.db, agent.id)], {
    routeReason: "direct",
    mention: { all: false, names: [], ids: mentionIds, unknown: [] },
  });
  return message;
}

// Reproduces the real incident: an agent that looks perfectly healthy on every
// liveness axis while it has been silent for 37 minutes, is sitting on three
// unread @mentions and is editing the same scratch file for the seventh time.
async function qaScenario(app, base, daemon, agent, launchId, channel) {
  const human = getMemberById(app.db, config.humanId);
  const spoken = appendMessage(app.db, {
    channelId: channel.id,
    senderId: agent.id,
    senderType: "agent",
    content: "认领俄罗斯方块验收",
    createdAt: minutesAgo(37),
  }).message;
  for (let index = 0; index < 3; index += 1) {
    const { message } = appendMessage(app.db, {
      channelId: channel.id,
      senderId: human.id,
      senderType: "human",
      content: `@${agent.name} 坦克大战第 ${index + 1} 轮验收`,
      mentionIds: [agent.id],
      createdAt: minutesAgo(36 - index),
    });
    await app.fanout(message);
  }
  const first = Date.now() - 7 * MINUTE;
  let seq = 1;
  for (let index = 0; index < 7; index += 1) {
    const at = first + index * MINUTE;
    sendTool(daemon, agent.id, launchId, {
      seq: seq++, at, toolName: "Edit", target: "/tmp/construct-probe.mjs",
    });
    for (let beat = 0; beat < 4; beat += 1) {
      sendHeartbeat(daemon, agent.id, launchId, seq++, at + (beat + 1) * 10_000);
    }
  }
  await awaitFrames(app, agent.id, seq - 1);
  return { spoken, frames: seq - 1 };
}

function viewOf(payload, agentId) {
  return payload.agents.find((agent) => agent.id === agentId);
}

function kinds(view) {
  return view.signals.map((signal) => signal.kind).sort();
}

test("the board lists only running agents and never invents a progress percentage", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const running = await createAgent(base, "fin_rd");
  const stopped = await createAgent(base, "fin_pe");
  await startAgent(base, daemon, running);

  const payload = app.board.snapshot();
  assert.equal(payload.counts.running, 1);
  assert.deepEqual(payload.agents.map((agent) => agent.id), [running.id]);
  assert.equal(viewOf(payload, stopped.id), undefined);
  assert.equal(payload.thresholds.silenceMs, 15 * MINUTE);
  const view = viewOf(payload, running.id);
  assert.equal(view.running, true);
  assert.equal(view.lifecycleState, "running");
  assert.ok(view.session.startedAt);
  assert.equal(view.currentAction, null);
  assert.equal(view.backlog.total, 0);
  for (const key of ["progress", "percent", "eta", "estimatedCompletion"]) {
    assert.equal(key in view, false);
  }
  await daemon.close();
});

test("silence, unread mentions and a repeated action are all derived from server evidence", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_qa");
  const launchId = await startAgent(base, daemon, agent);
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "坦克大战", memberIds: [human.id, agent.id],
  });
  await qaScenario(app, base, daemon, agent, launchId, channel);

  const payload = app.board.snapshot();
  const view = viewOf(payload, agent.id);
  assert.ok(view, "running agent must be on the board");

  // What it is actually doing right now, not "Tool finished".
  assert.equal(view.currentAction.toolName, "Edit");
  assert.equal(view.currentAction.target, "/tmp/construct-probe.mjs");
  assert.equal(view.currentAction.repeatCount, 7);
  assert.ok(view.currentAction.spanMs >= 6 * MINUTE);

  // How long it has been silent towards the room.
  assert.ok(view.output.silenceMs >= 36 * MINUTE);
  assert.equal(view.output.lastMessageChannelId, channel.id);

  // How much addressed work it has not picked up.
  assert.equal(view.backlog.total, 3);
  assert.equal(view.backlog.mentioned, 3);
  assert.ok(view.backlog.oldestMentionedAgeMs >= 35 * MINUTE);
  assert.equal(view.backlog.byChannel[0].channelLabel, "#坦克大战");
  assert.equal(view.backlog.byChannel[0].mentioned, 3);
  assert.equal(view.backlog.items.length, 3);
  assert.ok(view.backlog.items[0].preview.includes("坦克大战第 1 轮验收"));

  assert.deepEqual(kinds(view), ["backlog", "silent", "spinning"]);
  const spinning = view.signals.find((signal) => signal.kind === "spinning");
  assert.equal(spinning.metrics.repeatCount, 7);
  assert.equal(spinning.metrics.target, "/tmp/construct-probe.mjs");
  const backlog = view.signals.find((signal) => signal.kind === "backlog");
  assert.equal(backlog.severity, "critical");
  assert.deepEqual(backlog.metrics.channels, ["#坦克大战"]);
  assert.equal(payload.counts.critical, 1);
  assert.equal(payload.counts.agentsWithAttention, 1);

  // A heartbeat is liveness, not work: forty more of them change nothing.
  let seq = 100;
  for (let index = 0; index < 40; index += 1) {
    sendHeartbeat(daemon, agent.id, launchId, seq++, Date.now() - 30_000 + index * 100);
  }
  await awaitFrames(app, agent.id, 35 + 40);
  const after = viewOf(app.board.snapshot(), agent.id);
  assert.equal(after.currentAction.repeatCount, 7);
  assert.equal(after.signals.find((signal) => signal.kind === "spinning").metrics.repeatCount, 7);
  assert.equal(after.activity.isHeartbeat, true);
  // Liveness is a counter, not forty rows of "Tool finished". The envelope is
  // filtered out of the timeline so the real actions stay readable.
  assert.ok(after.timelineStats.heartbeatFrames >= 40);
  assert.equal(after.timelineStats.actionFrames, 7);
  assert.equal(after.timeline.some((row) => row.isHeartbeat), false);
  assert.equal(after.timeline.some((row) => row.detailKind === "tool_end"), false);
  assert.equal(after.timeline.length, 1, "seven identical edits collapse into one row");
  assert.equal(after.timeline[0].toolName, "Edit");
  assert.equal(after.timeline[0].count, 7);
  await daemon.close();
});

test("speaking in the room and draining the inbox clear the corresponding signals", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_qa2");
  const launchId = await startAgent(base, daemon, agent);
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "恢复验证", memberIds: [human.id, agent.id],
  });
  await qaScenario(app, base, daemon, agent, launchId, channel);
  assert.deepEqual(kinds(viewOf(app.board.snapshot(), agent.id)), ["backlog", "silent", "spinning"]);

  appendMessage(app.db, {
    channelId: channel.id, senderId: agent.id, senderType: "agent", content: "进度回执：仍在处理",
  });
  app.hub.drainEvents(getMemberById(app.db, agent.id));
  const view = viewOf(app.board.snapshot(), agent.id);
  assert.equal(view.output.silenceMs < MINUTE, true);
  assert.equal(view.backlog.total, 0);
  assert.equal(view.backlog.mentioned, 0);
  // Speaking is exactly the evidence the spin alert was waiting for, so it
  // clears too. The objective repeat count itself stays visible regardless.
  assert.deepEqual(kinds(view), []);
  assert.equal(view.currentAction.repeatCount, 7);
  assert.equal(view.attention.length, 0);
  await daemon.close();
});

test("a DM private message counts as addressed work in the @me backlog", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_dm");
  await startAgent(base, daemon, agent);
  const dm = await request(base, `/api/agents/${agent.id}/dm`, { method: "POST", body: {} });
  assert.equal(dm.status, 200);
  assert.equal(dm.body.channel.kind, "dm");
  const posted = await request(base, `/api/channels/${dm.body.channel.id}/messages`, {
    method: "POST",
    body: { content: "raft 是商业产品，那git仓库里是什么，可以开源部署？" },
  });
  assert.equal(posted.status, 201);
  const view = viewOf(app.board.snapshot(), agent.id);
  assert.equal(view.backlog.total, 1);
  // DM 私信即点名：没有 @ 也等同 @我，不能对私信积压显示 0。
  assert.equal(view.backlog.mentioned, 1);
  assert.equal(view.backlog.items[0].mentioned, true);
  await daemon.close();
});

test("a stalled runtime is reported as critical even while heartbeats keep arriving", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_stall");
  const launchId = await startAgent(base, daemon, agent);
  daemon.send({
    type: "agent:activity",
    agentId: agent.id,
    detail: "Runtime stalled",
    detailKind: "runtime_stalled",
    launchId,
    clientSeq: 1,
    observedAtMs: Date.now() - 2 * MINUTE,
    isHeartbeat: false,
  });
  await awaitFrames(app, agent.id, 1);
  const view = viewOf(app.board.snapshot(), agent.id);
  const stalled = view.signals.find((signal) => signal.kind === "stalled");
  assert.ok(stalled);
  assert.equal(stalled.severity, "critical");
  assert.equal(stalled.metrics.detailKind, "runtime_stalled");
  assert.equal(view.attention.some((signal) => signal.kind === "stalled"), true);
  await daemon.close();
});

test("acknowledgement silences only the exact evidence, and new evidence breaks through", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_ack");
  await startAgent(base, daemon, agent);
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "确认验证", memberIds: [human.id, agent.id],
  });
  const { message } = appendMessage(app.db, {
    channelId: channel.id, senderId: agent.id, senderType: "agent", content: "开始", createdAt: minutesAgo(20),
  });
  deliverPending(app, agent, channel, "顺手看一下这个");

  let view = viewOf(app.board.snapshot(), agent.id);
  assert.equal(view.signals.find((signal) => signal.kind === "silent").signature, "silent:1");
  assert.equal(view.attention.length, 1);

  const acked = await request(base, "/api/activity-board/ack", {
    method: "POST", body: { agentId: agent.id, signalKey: "silent" },
  });
  assert.equal(acked.status, 200);
  view = viewOf(acked.body, agent.id);
  const silent = view.signals.find((signal) => signal.kind === "silent");
  assert.equal(silent.acked, true);
  assert.equal(silent.suppressed, true);
  assert.equal(view.attention.length, 0);
  assert.equal(acked.body.counts.attention, 0);

  // Same bucket, still acknowledged.
  backdate(app, message.id, 25);
  view = viewOf(app.board.snapshot(), agent.id);
  assert.equal(view.signals.find((signal) => signal.kind === "silent").suppressed, true);

  // Genuinely worse evidence is a new signature and must alert again.
  backdate(app, message.id, 46);
  view = viewOf(app.board.snapshot(), agent.id);
  const worse = view.signals.find((signal) => signal.kind === "silent");
  assert.equal(worse.signature, "silent:3");
  assert.equal(worse.acked, false);
  // Duration alone never escalates: nothing here was an ignored @mention.
  assert.equal(worse.severity, "warning");
  assert.equal(view.attention.length, 1);

  const invalid = await request(base, "/api/activity-board/ack", {
    method: "POST", body: { agentId: agent.id, signalKey: "not_a_signal" },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_signal_key");
  await daemon.close();
});

test("mute is per agent, bounded, and reversible", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_mute");
  await startAgent(base, daemon, agent);
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "静音验证", memberIds: [human.id, agent.id],
  });
  appendMessage(app.db, {
    channelId: channel.id, senderId: agent.id, senderType: "agent", content: "开始", createdAt: minutesAgo(50),
  });
  deliverPending(app, agent, channel, "顺手看一下这个");
  assert.equal(viewOf(app.board.snapshot(), agent.id).attention.length, 1);

  const muted = await request(base, "/api/activity-board/mute", {
    method: "POST", body: { agentId: agent.id, minutes: 30 },
  });
  assert.equal(muted.status, 200);
  let view = viewOf(muted.body, agent.id);
  assert.ok(view.mutedUntil);
  assert.equal(view.attention.length, 0);
  assert.equal(view.signals.every((signal) => signal.suppressed && signal.muted), true);
  assert.equal(muted.body.counts.attention, 0);

  const lifted = await request(base, "/api/activity-board/mute", {
    method: "POST", body: { agentId: agent.id, minutes: 0 },
  });
  view = viewOf(lifted.body, agent.id);
  assert.equal(view.mutedUntil, null);
  assert.equal(view.attention.length, 1);

  const invalid = await request(base, "/api/activity-board/mute", {
    method: "POST", body: { agentId: agent.id, minutes: 99999 },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_mute_minutes");
  await daemon.close();
});

test("a signal that clears and returns with the same evidence waits out the cooldown", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_flap");
  await startAgent(base, daemon, agent);
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "抖动验证", memberIds: [human.id, agent.id],
  });
  const { message } = appendMessage(app.db, {
    channelId: channel.id, senderId: agent.id, senderType: "agent", content: "开始", createdAt: minutesAgo(16),
  });
  deliverPending(app, agent, channel, "顺手看一下这个");
  assert.equal(viewOf(app.board.snapshot(), agent.id).attention.length, 1);

  // It speaks: the signal genuinely goes away.
  const { message: fresh } = appendMessage(app.db, {
    channelId: channel.id, senderId: agent.id, senderType: "agent", content: "回执",
  });
  let view = viewOf(app.board.snapshot(), agent.id);
  assert.equal(view.signals.some((signal) => signal.kind === "silent"), false);
  assert.equal(view.attention.length, 0);
  assert.ok(app.db.prepare(
    "SELECT cleared_at FROM agent_attention WHERE agent_id=? AND signal_key='silent'",
  ).get(agent.id).cleared_at);

  // The same bucket of silence comes straight back: cooled down, not re-alerted.
  backdate(app, fresh.id, 16);
  view = viewOf(app.board.snapshot(), agent.id);
  const silent = view.signals.find((signal) => signal.kind === "silent");
  assert.equal(silent.signature, "silent:1");
  assert.equal(silent.cooling, true);
  assert.equal(silent.suppressed, true);
  assert.equal(view.attention.length, 0);

  // A different bucket is new evidence and is never cooled down.
  backdate(app, fresh.id, 31);
  view = viewOf(app.board.snapshot(), agent.id);
  assert.equal(view.signals.find((signal) => signal.kind === "silent").suppressed, false);
  assert.equal(view.attention.length, 1);
  assert.equal(message.id !== fresh.id, true);
  await daemon.close();
});

test("the board REST surface and global stream expose the same objective state", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_api");
  const launchId = await startAgent(base, daemon, agent);
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "接口验证", memberIds: [human.id, agent.id],
  });
  await qaScenario(app, base, daemon, agent, launchId, channel);

  const listed = await request(base, "/api/activity-board");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.counts.running, 1);
  assert.equal(listed.body.attention.length, 3);

  const detail = await request(base, `/api/activity-board/agents/${agent.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.agent.id, agent.id);
  assert.ok(detail.body.agent.timeline.length > 0);
  assert.equal(detail.body.agent.backlog.items.length, 3);

  const missing = await request(base, "/api/activity-board/agents/does-not-exist");
  assert.equal(missing.status, 404);

  const stream = await openSse(base, "/api/activity-board/events");
  try {
    const first = await stream.next((event) => event.event === "agent.board");
    assert.equal(first.data.counts.running, 1);
    assert.equal(first.data.agents[0].id, agent.id);
    assert.ok(first.data.generatedAt);
  } finally {
    stream.close();
  }
  await daemon.close();
});

test("a nudge carries only objective facts and lands exactly where the user chose", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_nudge");
  const launchId = await startAgent(base, daemon, agent);
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "坦克大战", memberIds: [human.id, agent.id],
  });
  await qaScenario(app, base, daemon, agent, launchId, channel);

    // The drawer previews the very same draft, so the wording cannot drift
  // between what the user reads and what the agent receives.
  const preview = await request(base, `/api/agents/${agent.id}/nudge-draft`);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.agentId, agent.id);

  const dm = await request(base, `/api/agents/${agent.id}/nudge`, { method: "POST", body: {} });
  assert.equal(dm.status, 201);
  assert.equal(dm.body.channel.kind, "dm");
  assert.equal(dm.body.draft, preview.body.draft);
  assert.ok(dm.body.draft.includes("37 分钟"));
  assert.ok(dm.body.draft.includes("3 条 @你（含私信）的消息尚未处理"));
  assert.ok(dm.body.draft.includes("#坦克大战(3)"));
  assert.ok(dm.body.draft.includes("Edit /tmp/construct-probe.mjs"));
  assert.ok(dm.body.draft.includes("已连续重复 7 次"));
  assert.equal(/%|百分之|预计完成|ETA/.test(dm.body.draft), false);
  assert.equal(dm.body.message.content, dm.body.draft);
  assert.ok(dm.body.fanout.some((delivery) => delivery.agentId === agent.id && delivery.sent));

  const inChannel = await request(base, `/api/agents/${agent.id}/nudge`, {
    method: "POST", body: { channelId: channel.id, content: "请先回执坦克大战的优先级" },
  });
  assert.equal(inChannel.status, 201);
  assert.equal(inChannel.body.channel.id, channel.id);
  assert.equal(inChannel.body.message.content, "请先回执坦克大战的优先级");
  assert.deepEqual(inChannel.body.message.mentionIds, [agent.id]);

  const unknownChannel = await request(base, `/api/agents/${agent.id}/nudge`, {
    method: "POST", body: { channelId: "nope" },
  });
  assert.equal(unknownChannel.status, 404);
  const unknownDraft = await request(base, "/api/agents/nope/nudge-draft");
  assert.equal(unknownDraft.status, 404);
  await daemon.close();
});

// A restart is two receipts, not one: the stop must name the launch that is
// currently running, and the start must name the freshly dispatched launch.
async function restartRound(base, daemon, agentId, activeLaunchId, outcome) {
  const count = (type) => daemon.frames.filter((frame) =>
    frame.type === type && frame.agentId === agentId).length;
  const startsBefore = count("agent:start");
  const stopsBefore = count("agent:stop");
  const pending = request(base, `/api/agents/${agentId}/restart`, { method: "POST", body: {} });
  await eventually(() => count("agent:stop") > stopsBefore);
  daemon.send({ type: "agent:status", agentId, status: "inactive", launchId: activeLaunchId });
  const start = await eventually(() => {
    const list = daemon.frames.filter((frame) => frame.type === "agent:start" && frame.agentId === agentId);
    return list.length > startsBefore ? list.at(-1) : null;
  });
  daemon.send({
    type: "agent:status",
    agentId,
    status: outcome,
    launchId: start.launchId,
    ...outcome === "inactive" ? { error: "boom" } : {},
  });
  return { response: await pending, launchId: start.launchId };
}

test("restart waits for the daemon receipt and reports a failed start honestly", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_restart");
  const firstLaunch = await startAgent(base, daemon, agent);

  const up = await restartRound(base, daemon, agent.id, firstLaunch, "active");
  assert.equal(up.response.status, 200);
  assert.equal(up.response.body.ok, true);
  assert.equal(up.response.body.started, true);
  assert.equal(up.response.body.state, "running");
  assert.equal(up.response.body.agent.lifecycleState, "running");
  assert.equal(viewOf(app.board.snapshot(), agent.id).running, true);

  const down = await restartRound(base, daemon, agent.id, up.launchId, "inactive");
  assert.equal(down.response.status, 502);
  assert.equal(down.response.body.ok, false);
  assert.equal(down.response.body.code, "restart_failed");
  assert.equal(down.response.body.started, false);
  assert.equal(down.response.body.agent.lifecycleState, "start_failed");
  assert.equal(app.board.snapshot().counts.running, 0);
  await daemon.close();
});

// The exact false positive that made every idle agent look broken: a session is
// enabled, nothing was ever delivered to it, and it has not spoken for an hour.
// That is idle, not an incident.
test("an idle agent with an empty inbox is never reported as silent", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_idle");
  await startAgent(base, daemon, agent);
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "空闲验证", memberIds: [human.id, agent.id],
  });
  appendMessage(app.db, {
    channelId: channel.id, senderId: agent.id, senderType: "agent",
    content: "待命中", createdAt: minutesAgo(61),
  });

  const view = viewOf(app.board.snapshot(), agent.id);
  assert.ok(view.output.silenceMs >= 60 * MINUTE, "the silence itself is still measured");
  assert.equal(view.owesReceipt, false);
  assert.equal(view.idle, true);
  assert.deepEqual(view.signals, []);
  assert.deepEqual(view.attention, []);
  assert.equal(app.board.snapshot().counts.attention, 0);

  // The moment work is actually delivered, the same silence becomes reportable.
  deliverPending(app, agent, channel, "帮忙看一下这个");
  const owed = viewOf(app.board.snapshot(), agent.id);
  assert.equal(owed.idle, false);
  assert.equal(owed.owesReceipt, true);
  assert.deepEqual(kinds(owed), ["silent"]);
  await daemon.close();
});

test("work delivered without a single action or reply is reported as unwoken", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_unwoken");
  const launchId = await startAgent(base, daemon, agent);
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "唤醒验证", memberIds: [human.id, agent.id],
  });
  const pending = deliverPending(app, agent, channel, "@fin_unwoken 开始验收", 40, [agent.id]);

  const view = viewOf(app.board.snapshot(), agent.id);
  const unwoken = view.signals.find((signal) => signal.kind === "unwoken");
  assert.ok(unwoken, "the delivery→wake-up chain itself must be named");
  assert.equal(unwoken.severity, "critical");
  assert.equal(unwoken.signature, `unwoken:${pending.id}`);
  assert.equal(unwoken.metrics.pending, 1);
  assert.equal(unwoken.metrics.mentioned, 1);
  assert.ok(unwoken.metrics.waitedMs >= 40 * MINUTE);
  assert.deepEqual(unwoken.metrics.channels, ["#唤醒验证"]);
  assert.equal(unwoken.metrics.lastActivityAt, null);

  // One real action after the delivery is proof that it woke up.
  sendTool(daemon, agent.id, launchId, {
    seq: 1, at: Date.now(), toolName: "shell", target: "raft task list",
  });
  await awaitFrames(app, agent.id, 1);
  const awake = viewOf(app.board.snapshot(), agent.id);
  assert.equal(awake.signals.some((signal) => signal.kind === "unwoken"), false);
  await daemon.close();
});

test("a session that owes work but has never emitted a frame is unobserved", async (t) => {
  const { app, base } = await setup(t, { activityBoardThresholds: { heartbeatGapMs: 1 } });
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_blind");
  const launchId = await startAgent(base, daemon, agent);
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "零帧验证", memberIds: [human.id, agent.id],
  });
  deliverPending(app, agent, channel, "看一下");

  const view = viewOf(app.board.snapshot(), agent.id);
  const unobserved = view.signals.find((signal) => signal.kind === "unobserved");
  assert.ok(unobserved, "zero frames must not short-circuit the observation gap");
  assert.equal(unobserved.metrics.neverObserved, true);
  assert.equal(unobserved.metrics.frames, 0);
  assert.equal(view.activity.lastAt, null);

  sendHeartbeat(daemon, agent.id, launchId, 1, Date.now());
  await awaitFrames(app, agent.id, 1);
  const seen = viewOf(app.board.snapshot(), agent.id);
  assert.equal(seen.signals.find((signal) => signal.kind === "unobserved").metrics.neverObserved, false);
  assert.equal(seen.timelineStats.heartbeatFrames, 1);
  assert.deepEqual(seen.timeline, [], "a bare heartbeat is not a timeline row");
  await daemon.close();
});

test("the timeline keeps real actions and summarises the transport envelope", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_timeline");
  const launchId = await startAgent(base, daemon, agent);
  const start = Date.now() - 60_000;
  let seq = 0;
  const frame = (offsetSeconds, detailKind, extra = {}) => {
    seq += 1;
    daemon.send({
      type: "agent:activity",
      agentId: agent.id,
      detail: detailKind,
      detailKind,
      launchId,
      clientSeq: seq,
      observedAtMs: start + offsetSeconds * 1000,
      isHeartbeat: false,
      ...extra,
    });
  };
  const tool = (offsetSeconds, toolName, target) => frame(offsetSeconds, "tool_started", {
    activityKind: "tool",
    entries: [{ kind: "tool_start", toolName, toolInput: target, activity: "tool", detailKind: "tool_started" }],
  });

  frame(0, "thinking_started");
  frame(1, "model_response_started");
  tool(2, "shell", "raft manual search");
  frame(3, "tool_end");
  frame(4, "thinking_end");
  // The phantom row: a liveness heartbeat carrying an action-looking label.
  frame(5, "running_command", { isHeartbeat: true, detail: "Running command…" });
  tool(6, "send_message", "dm:@chencheng");
  frame(7, "tool_end");
  tool(8, "list_tasks", "");
  frame(9, "tool_end");
  // Partial model reasoning is the agent thinking out loud, not an action.
  frame(10, "model_response_started", { entries: [{ kind: "text", text: "我先看看收件箱里有什么" }] });
  frame(11, "starting", { detail: "Starting…" });
  await awaitFrames(app, agent.id, seq);

  const view = viewOf(app.board.snapshot(), agent.id);
  assert.deepEqual(view.timeline.map((row) => row.toolName), ["list_tasks", "send_message", "shell"]);
  assert.equal(view.timeline.every((row) => row.count === 1), true);
  assert.equal(view.timelineStats.frames, 12);
  assert.equal(view.timelineStats.actionFrames, 3);
  assert.equal(view.timelineStats.envelopeFrames, 8);
  assert.equal(view.timelineStats.heartbeatFrames, 1);
  assert.equal(view.timelineStats.collapsedRows, 3);
  assert.ok(view.timelineStats.lastActionAt);
  assert.equal(view.activity.frames, 12);
  // The heartbeat never becomes "what it is doing right now".
  assert.equal(view.currentAction.toolName, "list_tasks");
  await daemon.close();
});

test("repeated identical actions collapse into one row once the envelope is gone", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_collapse");
  const launchId = await startAgent(base, daemon, agent);
  const start = Date.now() - 4 * MINUTE;
  let seq = 0;
  // Exactly the live shape: six read_history calls, each separated by a chunk of
  // model reasoning. Interleaved text used to defeat the collapse entirely.
  for (let index = 0; index < 6; index += 1) {
    seq += 1;
    daemon.send({
      type: "agent:activity", agentId: agent.id, detailKind: "model_response_started",
      detail: "model_response_started", launchId, clientSeq: seq,
      observedAtMs: start + index * 20_000, isHeartbeat: false,
      entries: [{ kind: "text", text: `第 ${index + 1} 段推理` }],
    });
    sendTool(daemon, agent.id, launchId, {
      seq: ++seq, at: start + index * 20_000 + 5_000, toolName: "read_history", target: "Reading history…",
    });
  }
  await awaitFrames(app, agent.id, seq);

  const view = viewOf(app.board.snapshot(), agent.id);
  assert.equal(view.timeline.length, 1);
  assert.equal(view.timeline[0].toolName, "read_history");
  assert.equal(view.timeline[0].count, 6);
  assert.equal(view.timelineStats.actionFrames, 6);
  assert.equal(view.timelineStats.envelopeFrames, 6);
  assert.equal(view.currentAction.repeatCount, 6);
  await daemon.close();
});

test("control-plane holds are not actions, concrete work and faults still are", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_kinds");
  const launchId = await startAgent(base, daemon, agent);
  const start = Date.now() - 3 * MINUTE;
  let seq = 0;
  const frame = (detailKind, detail) => {
    seq += 1;
    daemon.send({
      type: "agent:activity", agentId: agent.id, detailKind, detail: detail || detailKind,
      launchId, clientSeq: seq, observedAtMs: start + seq * 10_000, isHeartbeat: false,
    });
  };

  // The live architect turn ended on a `freshness_hold` status row: a local
  // "review the newer context before retrying" decision, not something it did.
  frame("message_received");
  frame("runtime_starting");
  frame("freshness_hold", "decision: local hold; review the newer context before retrying");
  frame("computer_restarted");
  frame("synthetic_repair");
  frame("other");
  // Concrete work without a tool name, and a fault worth seeing next to the
  // stalled signal.
  frame("checking_messages", "Checking messages…");
  frame("running_command", "/bin/zsh -lc 'raft manual search'");
  frame("runtime_crashed", "Runtime crashed");
  await awaitFrames(app, agent.id, seq);

  const view = viewOf(app.board.snapshot(), agent.id);
  assert.deepEqual(view.timeline.map((row) => row.detailKind), [
    "runtime_crashed", "running_command", "checking_messages",
  ]);
  assert.equal(view.timelineStats.frames, 9);
  assert.equal(view.timelineStats.actionFrames, 3);
  assert.equal(view.timelineStats.envelopeFrames, 6);
  assert.equal(view.timelineStats.heartbeatFrames, 0);
  assert.equal(view.timeline.some((row) => row.detailKind === "freshness_hold"), false);
  await daemon.close();
});

test("working, holding and idle are three separate states backed by fresh evidence", async (t) => {
  const { app, base } = await setup(t);
  const daemon = await connectReady(app);
  const agent = await createAgent(base, "fin_states");
  const launchId = await startAgent(base, daemon, agent);
  const human = getMemberById(app.db, config.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "三态验证", memberIds: [human.id, agent.id],
  });

  // A turn that finished 40 minutes ago: its last edit must never be presented
  // as "what the agent is doing now", and a live process alone is not work.
  sendTool(daemon, agent.id, launchId, {
    seq: 1, at: Date.now() - 40 * MINUTE, toolName: "Edit", target: "/tmp/old.mjs",
  });
  await awaitFrames(app, agent.id, 1);
  let payload = app.board.snapshot();
  let view = viewOf(payload, agent.id);
  assert.equal(view.working, false);
  assert.equal(view.holding, false);
  assert.equal(view.currentAction, null);
  assert.equal(view.idle, true);
  assert.equal(payload.counts.running, 1);
  assert.equal(payload.counts.working, 0);

  // Owed work without fresh evidence is awaiting a receipt, not working.
  deliverPending(app, agent, channel, "看一下这个", 5);
  let owedPayload = app.board.snapshot();
  view = viewOf(owedPayload, agent.id);
  assert.equal(view.idle, false);
  assert.equal(view.owesReceipt, true);
  assert.equal(view.working, false);
  assert.equal(view.currentAction, null);
  // The strip lead must account for the visible chip.
  assert.equal(owedPayload.counts.awaitingReceipt, 1);
  assert.equal(owedPayload.counts.holding, 0);

  // A control-plane hold loop keeps the session awake but performs no work.
  daemon.send({
    type: "agent:activity", agentId: agent.id, detailKind: "freshness_hold",
    detail: "decision: local hold; review the newer context before retrying",
    launchId, clientSeq: 2, observedAtMs: Date.now(), isHeartbeat: false,
  });
  await awaitFrames(app, agent.id, 2);
  let heldPayload = app.board.snapshot();
  view = viewOf(heldPayload, agent.id);
  assert.equal(view.holding, true);
  assert.equal(view.working, false);
  assert.equal(view.idle, false);
  assert.equal(view.currentAction, null);
  // Buckets are disjoint: the parked session counts as holding, not receipt debt.
  assert.equal(heldPayload.counts.holding, 1);
  assert.equal(heldPayload.counts.awaitingReceipt, 0);

  // Fresh concrete evidence flips it to working and restores the current action.
  sendTool(daemon, agent.id, launchId, { seq: 3, at: Date.now(), toolName: "shell", target: "npm test" });
  await awaitFrames(app, agent.id, 3);
  payload = app.board.snapshot();
  view = viewOf(payload, agent.id);
  assert.equal(view.working, true);
  assert.equal(view.holding, false);
  assert.equal(view.currentAction.toolName, "shell");
  assert.equal(payload.counts.working, 1);
  assert.equal(payload.counts.holding, 0);
  assert.equal(payload.counts.awaitingReceipt, 0);
  await daemon.close();
});

function openSse(base, path) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.get(`${base}${withTokenQuery(path, authToken)}`, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`SSE returned HTTP ${res.statusCode}`));
        return;
      }
      const queued = [];
      const waiters = [];
      let buffer = "";
      const client = {
        next(predicate = () => true, timeout = 3_000) {
          const index = queued.findIndex(predicate);
          if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
          return new Promise((resolveNext, rejectNext) => {
            const waiter = { predicate, resolve: resolveNext, timer: null };
            waiter.timer = setTimeout(() => {
              const at = waiters.indexOf(waiter);
              if (at >= 0) waiters.splice(at, 1);
              rejectNext(new Error("timed out waiting for SSE event"));
            }, timeout);
            waiters.push(waiter);
          });
        },
        close() {
          for (const waiter of waiters.splice(0)) clearTimeout(waiter.timer);
          req.destroy();
        },
      };
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        for (;;) {
          const boundary = buffer.indexOf("\n\n");
          if (boundary < 0) break;
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (!raw || raw.startsWith(":")) continue;
          const event = { event: "message", data: null };
          const data = [];
          for (const line of raw.split("\n")) {
            if (line.startsWith("event:")) event.event = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          }
          event.data = data.length ? JSON.parse(data.join("\n")) : null;
          const at = waiters.findIndex((waiter) => waiter.predicate(event));
          if (at >= 0) {
            const [waiter] = waiters.splice(at, 1);
            clearTimeout(waiter.timer);
            waiter.resolve(event);
          } else {
            queued.push(event);
          }
        }
      });
      settled = true;
      resolve(client);
    });
    req.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}