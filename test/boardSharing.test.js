import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { registerUser } from "../src/auth.js";
import { ALL_CHANNEL_NAME, createChannel, getChannelByName, syncGeneralMembers } from "../src/channels.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { getMemberById, mintAgentToken, upsertMember } from "../src/members.js";
import { appendMessage } from "../src/messages.js";
import { connectDaemonSocket } from "./daemonClient.js";
import { withTokenQuery } from "./authHelper.js";

async function setup(t) {
  const app = createApp({
    dbPath: ":memory:",
    publicUrl: "http://127.0.0.1:8787",
    agentOperationTimeoutMs: 500,
    // 看板由测试显式驱动；B 机 SQLite 可见集每次现装配，成员变更立即生效。
    activityBoardRefreshMs: 600_000,
  });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  app.db.prepare("UPDATE computer SET runtimes_json=? WHERE id=?")
    .run(JSON.stringify(["builtin", "codex", "pi"]), config.machineId);

  const owner = registerUser(app.db, { email: "owner@example.com", password: "password123", displayName: "群主甲" });
  const member = registerUser(app.db, { email: "member@example.com", password: "password123", displayName: "成员乙" });
  const outsider = registerUser(app.db, { email: "outsider@example.com", password: "password123", displayName: "旁观丙" });
  const agent = upsertMember(app.db, {
    kind: "agent", name: "shared_agent", displayName: "成员Agent", credentialKey: mintAgentToken(71),
    creatorId: member.humanId, computerId: config.machineId, runtime: "builtin", model: "m",
  });
  // 与真实创建 Agent 的链路一致：新 Agent 同步进创建者的私有 #ALL。
  syncGeneralMembers(app.db, member.humanId);
  const channel = createChannel(app.db, {
    kind: "public", name: "共享看板", ownerId: owner.humanId,
    memberIds: [owner.humanId, member.humanId, agent.id],
  });
  const privateAll = getChannelByName(app.db, ALL_CHANNEL_NAME, member.humanId);
  assert.ok(privateAll, "registered member must own a private #ALL");

  const daemon = await connectDaemonSocket(app, config.computerApiKey);
  t.after(() => daemon.close());
  await eventually(() => daemon.frames.find((frame) => frame.type === "machine:context"));
  daemon.send({ type: "ready", runtimes: ["builtin", "codex", "pi"], runningAgents: [] });
  const machineId = daemon.frames.find((frame) => frame.type === "machine:context").machineId;
  await eventually(() => app.hub.snapshot().computers.find((item) => item.id === machineId)?.ready);

  return { app, base, daemon, owner, member, outsider, agent, channel, privateAll };
}

async function call(base, path, { method = "GET", body, token } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...token ? { Authorization: `Bearer ${token}` } : {},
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

async function startAgent(base, daemon, agent, token) {
  const pending = call(base, `/api/agents/${agent.id}/start`, { method: "POST", body: {}, token });
  const frame = await eventually(() => daemon.frames.find((item) =>
    item.type === "agent:start" && item.agentId === agent.id));
  daemon.send({ type: "agent:status", agentId: agent.id, status: "active", launchId: frame.launchId });
  const response = await pending;
  assert.equal(response.body.ok, true);
}

// 未消费的投递：共享频道一条 + 成员私有 #ALL 一条，验证共享行只透出前者明细。
function deliverPending(app, agent, channel, senderId, content, minutes) {
  const { message } = appendMessage(app.db, {
    channelId: channel.id,
    senderId,
    senderType: "human",
    content,
    mentionIds: [agent.id],
    createdAt: new Date(Date.now() - minutes * 60_000).toISOString(),
  });
  app.hub.noteMessage(message);
  app.hub.deliver(message, [getMemberById(app.db, agent.id)], {
    routeReason: "direct",
    mention: { all: false, names: [], ids: [agent.id], unknown: [] },
  });
  return message;
}

function openSse(base, path, token) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}${withTokenQuery(path, token)}`, (res) => {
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
          try {
            event.data = data.length ? JSON.parse(data.join("\n")) : null;
          } catch {
            continue;
          }
          const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(event));
          if (waiterIndex >= 0) {
            const [waiter] = waiters.splice(waiterIndex, 1);
            clearTimeout(waiter.timer);
            waiter.resolve(event);
          } else {
            queued.push(event);
          }
        }
      });
      resolve(client);
    });
    req.on("error", reject);
  });
}

test("same-channel agents are shared read-only with viewer-scoped details", async (t) => {
  const { app, base, daemon, owner, member, outsider, agent, channel, privateAll } = await setup(t);
  await startAgent(base, daemon, agent, member.token);
  deliverPending(app, agent, channel, owner.humanId, "共享频道里 @成员Agent", 2);
  deliverPending(app, agent, privateAll, member.humanId, "私有频道里 @成员Agent", 1);

  // 群主（非创建者）能看到同群 Agent，但明细只保留群主自己频道的条目；
  // 聚合计数保持真实值，私有 #ALL 的消息预览/频道名不泄露。
  const ownerBoard = await call(base, "/api/activity-board", { token: owner.token });
  assert.equal(ownerBoard.status, 200);
  const shared = ownerBoard.body.agents.find((item) => item.id === agent.id);
  assert.ok(shared, "channel owner must see the invited member's agent");
  assert.equal(shared.creatorId, member.humanId);
  assert.equal(shared.backlog.total, 2, "aggregate counts stay truthful");
  assert.equal(shared.backlog.items.length, 1);
  assert.equal(shared.backlog.items[0].channelId, channel.id);
  assert.deepEqual(shared.backlog.byChannel.map((bucket) => bucket.channelId), [channel.id]);

  const ownerDetail = await call(base, `/api/activity-board/agents/${agent.id}`, { token: owner.token });
  assert.equal(ownerDetail.status, 200);
  assert.equal(ownerDetail.body.agent.creatorId, member.humanId);
  assert.equal(ownerDetail.body.agent.backlog.items.length, 1);
  assert.equal(ownerDetail.body.agent.backlog.items[0].channelId, channel.id);

  // SSE 首帧同口径：共享行可见、明细按订阅者频道裁剪。
  const stream = await openSse(base, "/api/activity-board/events", owner.token);
  try {
    const first = await stream.next((event) => event.event === "agent.board");
    const sseRow = first.data.agents.find((item) => item.id === agent.id);
    assert.ok(sseRow);
    assert.equal(sseRow.backlog.items.length, 1);
    assert.equal(sseRow.backlog.items[0].channelId, channel.id);
  } finally {
    stream.close();
  }

  // 创建者本人看到完整明细（含私有 #ALL）。
  const memberBoard = await call(base, "/api/activity-board", { token: member.token });
  const ownRow = memberBoard.body.agents.find((item) => item.id === agent.id);
  assert.ok(ownRow);
  assert.equal(ownRow.backlog.total, 2);
  assert.equal(ownRow.backlog.items.length, 2);
  const memberDetail = await call(base, `/api/activity-board/agents/${agent.id}`, { token: member.token });
  assert.equal(memberDetail.status, 200);
  assert.equal(memberDetail.body.agent.backlog.items.length, 2);

  // 无关用户完全不可见。
  const outsiderBoard = await call(base, "/api/activity-board", { token: outsider.token });
  assert.equal(outsiderBoard.body.agents.some((item) => item.id === agent.id), false);
  const outsiderDetail = await call(base, `/api/activity-board/agents/${agent.id}`, { token: outsider.token });
  assert.equal(outsiderDetail.status, 404);
  assert.equal(outsiderDetail.body.code, "agent_not_found");

  // 治理动作仅创建者：群主 ack/mute 一律 404，创建者本人可操作。
  const foreignAck = await call(base, "/api/activity-board/ack", {
    method: "POST", token: owner.token, body: { agentId: agent.id, signalKey: "silent" },
  });
  assert.equal(foreignAck.status, 404);
  assert.equal(foreignAck.body.code, "agent_not_found");
  const foreignMute = await call(base, "/api/activity-board/mute", {
    method: "POST", token: owner.token, body: { agentId: agent.id, minutes: 30 },
  });
  assert.equal(foreignMute.status, 404);
  const ownAck = await call(base, "/api/activity-board/ack", {
    method: "POST", token: member.token, body: { agentId: agent.id, signalKey: "silent" },
  });
  assert.equal(ownAck.status, 200);

  // 创建者把 Agent 移出频道后，共享可见性立即失效。
  const removed = await call(base, `/api/channels/${channel.id}/members/${agent.id}`, {
    method: "DELETE", token: member.token,
  });
  assert.equal(removed.status, 200);
  const afterBoard = await call(base, "/api/activity-board", { token: owner.token });
  assert.equal(afterBoard.body.agents.some((item) => item.id === agent.id), false);
  const afterDetail = await call(base, `/api/activity-board/agents/${agent.id}`, { token: owner.token });
  assert.equal(afterDetail.status, 404);
});

test("member leaving cascades their agent out and shared visibility ends (B semantics)", async (t) => {
  const { app, base, daemon, owner, member, agent, channel } = await setup(t);
  await startAgent(base, daemon, agent, member.token);
  deliverPending(app, agent, channel, owner.humanId, "群里 @成员Agent", 1);

  const left = await call(base, `/api/channels/${channel.id}/leave`, { method: "POST", token: member.token });
  assert.equal(left.status, 200);
  assert.equal(left.body.left, true);

  // B 机语义：人类主动退群时其带入的 Agent 级联移出（self_left 审计），
  // 群主看板随之不再共享该 Agent——与 buc 分支「退群不级联」刻意不同。
  const stillMember = app.db.prepare(
    "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
  ).get(channel.id, agent.id);
  assert.equal(Boolean(stillMember), false, "agent leaves with its creator");
  const cascade = app.db.prepare(
    "SELECT reason FROM admin_audit WHERE action='channel_agent_removed' AND target_ref=? ORDER BY rowid DESC LIMIT 1",
  ).get(`${channel.id}:${agent.id}`);
  assert.equal(cascade?.reason, "self_left");
  const ownerBoard = await call(base, "/api/activity-board", { token: owner.token });
  assert.equal(ownerBoard.body.agents.some((item) => item.id === agent.id), false);
  const ownerDetail = await call(base, `/api/activity-board/agents/${agent.id}`, { token: owner.token });
  assert.equal(ownerDetail.status, 404);
});