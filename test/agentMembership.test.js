import test from "node:test";
import assert from "node:assert/strict";
import { adminToken } from "./authHelper.js";
import { createSession, registerUser } from "../src/auth.js";
import { createChannel, createThread, getChannelByName } from "../src/channels.js";
import { createApp } from "../src/index.js";
import { mintAgentToken, upsertMember } from "../src/members.js";
import { appendMessage } from "../src/messages.js";

async function setup(t) {
  const app = createApp({ dbPath: ":memory:", activityBoardRefreshMs: 600_000, maxAgentHops: 8 });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const owner = registerUser(app.db, { email: "owner@example.com", password: "password123", displayName: "群主甲" });
  const member = registerUser(app.db, { email: "member@example.com", password: "password123", displayName: "成员乙" });
  const outsider = registerUser(app.db, { email: "outsider@example.com", password: "password123", displayName: "旁观丙" });
  const agentOwner = upsertMember(app.db, {
    kind: "agent", name: "owner_agent", displayName: "群主Agent", credentialKey: mintAgentToken(51), creatorId: owner.humanId,
  });
  const agentMember = upsertMember(app.db, {
    kind: "agent", name: "member_agent", displayName: "成员Agent", credentialKey: mintAgentToken(52), creatorId: member.humanId,
  });
  const channel = createChannel(app.db, {
    kind: "public", name: "带Agent入群", ownerId: owner.humanId,
    memberIds: [owner.humanId, member.humanId],
  });
  const anchor = appendMessage(app.db, {
    channelId: channel.id, senderId: owner.humanId, senderType: "human", content: "线程锚点",
  }).message;
  const thread = createThread(app.db, channel.id, anchor.id);
  return {
    app, base, channel, thread, owner, member, outsider, agentOwner, agentMember,
    ownerToken: createSession(app.db, owner.accountId).token,
    memberToken: createSession(app.db, member.accountId).token,
    outsiderToken: createSession(app.db, outsider.accountId).token,
    adminToken: adminToken(app),
  };
}

async function call(base, path, { method = "GET", body, token, agentId } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...token ? { Authorization: `Bearer ${token}` } : {},
      ...agentId ? { "x-agent-id": agentId } : {},
    },
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function agentAuditRows(db) {
  return db.prepare(
    "SELECT action, actor, target_ref AS targetRef, reason FROM admin_audit WHERE action LIKE 'channel_agent_%' ORDER BY rowid",
  ).all();
}

function activeIn(db, channelId, memberId) {
  return Boolean(db.prepare(
    "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
  ).get(channelId, memberId));
}

test("non-owner members can add their own agent but never someone else's", async (t) => {
  const { app, base, channel, thread, owner, member, ownerToken, memberToken, outsiderToken, agentOwner, agentMember } = await setup(t);

  const foreign = await call(base, `/api/channels/${channel.id}/members`, {
    method: "POST", token: memberToken, body: { agentId: agentOwner.id },
  });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.body.code, "agent_not_found");

  const added = await call(base, `/api/channels/${channel.id}/members`, {
    method: "POST", token: memberToken, body: { agentId: agentMember.id },
  });
  assert.equal(added.status, 200);
  assert.equal(added.body.agents.some((agent) => agent.id === agentMember.id), true);
  assert.equal(added.body.agents.find((agent) => agent.id === agentMember.id)?.creatorId, member.humanId);
  assert.equal(activeIn(app.db, channel.id, agentMember.id), true);
  assert.equal(activeIn(app.db, thread.id, agentMember.id), true, "agent also joins existing threads");

  // 重复添加幂等：仍返回 200，但不追加审计
  const readded = await call(base, `/api/channels/${channel.id}/members`, {
    method: "POST", token: memberToken, body: { agentId: agentMember.id },
  });
  assert.equal(readded.status, 200);

  const audits = agentAuditRows(app.db);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, "channel_agent_added");
  assert.equal(audits[0].actor, member.accountId);
  assert.equal(audits[0].reason, "member_added");
  assert.equal(audits[0].targetRef, `${channel.id}:${agentMember.id}`);

  // 非成员 outsider 既不能加也不能移
  const outsiderRemoves = await call(base, `/api/channels/${channel.id}/members/${agentMember.id}`, {
    method: "DELETE", token: outsiderToken,
  });
  assert.equal(outsiderRemoves.status, 403);

  const outsiderAdd = await call(base, `/api/channels/${channel.id}/members`, {
    method: "POST", token: outsiderToken, body: { agentId: agentMember.id },
  });
  assert.equal(outsiderAdd.status, 403);

  // 创建者本人可移除且幂等
  for (let i = 0; i < 2; i += 1) {
    const removed = await call(base, `/api/channels/${channel.id}/members/${agentMember.id}`, {
      method: "DELETE", token: memberToken,
    });
    assert.equal(removed.status, 200);
  }
  assert.equal(activeIn(app.db, channel.id, agentMember.id), false);
  assert.equal(activeIn(app.db, thread.id, agentMember.id), false);
  const removedAudits = agentAuditRows(app.db).filter((row) => row.action === "channel_agent_removed");
  assert.equal(removedAudits.length, 1, "repeat removal must not append another audit");
  assert.equal(removedAudits.every((row) => row.reason === "member_removed" && row.actor === member.accountId), true);

  // Agent 已离群时群主也不能移（防任意探测他人 Agent）
  const ownerRemovesAbsent = await call(base, `/api/channels/${channel.id}/members/${agentMember.id}`, {
    method: "DELETE", token: ownerToken,
  });
  assert.equal(ownerRemovesAbsent.status, 400);
  assert.equal(ownerRemovesAbsent.body.code, "agent_not_found");

  // 创建者重新拉入群后，群主可治理移出：审计区分 owner_removed，线程同步
  const readdedByCreator = await call(base, `/api/channels/${channel.id}/members`, {
    method: "POST", token: memberToken, body: { agentId: agentMember.id },
  });
  assert.equal(readdedByCreator.status, 200);
  const ownerRemoves = await call(base, `/api/channels/${channel.id}/members/${agentMember.id}`, {
    method: "DELETE", token: ownerToken,
  });
  assert.equal(ownerRemoves.status, 200);
  assert.equal(ownerRemoves.body.agents.some((agent) => agent.id === agentMember.id), false);
  assert.equal(activeIn(app.db, channel.id, agentMember.id), false);
  assert.equal(activeIn(app.db, thread.id, agentMember.id), false, "owner removal syncs threads too");
  const allRemoved = agentAuditRows(app.db).filter((row) => row.action === "channel_agent_removed");
  assert.equal(allRemoved.length, 2);
  assert.equal(allRemoved[1].reason, "owner_removed");
  assert.equal(allRemoved[1].actor, owner.accountId);
});

test("#ALL and DM channels reject agent membership changes", async (t) => {
  const { app, base, owner, ownerToken, memberToken, agentOwner, agentMember } = await setup(t);
  const all = getChannelByName(app.db, "ALL", owner.humanId);
  assert.ok(all, "each human owns an #ALL channel");
  const dm = createChannel(app.db, { kind: "dm", name: "dm-check", ownerId: owner.humanId, memberIds: [owner.humanId] });

  // 他人的 #ALL 不可见：先被成员校验拦下
  const foreignAll = await call(base, `/api/channels/${all.id}/members`, {
    method: "POST", token: memberToken, body: { agentId: agentMember.id },
  });
  assert.equal(foreignAll.status, 403);

  // 本人的 #ALL / DM 由系统管理或非频道类型，均拒绝
  const onAll = await call(base, `/api/channels/${all.id}/members`, {
    method: "POST", token: ownerToken, body: { agentId: agentOwner.id },
  });
  assert.equal(onAll.status, 400);
  assert.equal(onAll.body.code, "system_channel_membership");

  const onDm = await call(base, `/api/channels/${dm.id}/members`, {
    method: "POST", token: ownerToken, body: { agentId: agentOwner.id },
  });
  assert.equal(onDm.status, 400);
  assert.equal(onDm.body.code, "invalid_channel_kind");
});

test("removing a member cascades their agents with audit, event and channel receipt", async (t) => {
  const { app, base, channel, thread, member, ownerToken, memberToken, agentMember } = await setup(t);
  await call(base, `/api/channels/${channel.id}/members`, {
    method: "POST", token: memberToken, body: { agentId: agentMember.id },
  });
  const membership = [];
  const onMembership = (payload) => membership.push(payload);
  app.hub.events.on("channel.membership", onMembership);
  t.after(() => app.hub.events.off("channel.membership", onMembership));

  const removed = await call(base, `/api/channels/${channel.id}/members/${member.accountId}`, {
    method: "DELETE", token: ownerToken, body: { reason: "交接完成" },
  });
  assert.equal(removed.status, 200);
  assert.equal(activeIn(app.db, channel.id, member.humanId), false);
  assert.equal(activeIn(app.db, channel.id, agentMember.id), false, "agent leaves with its creator");
  assert.equal(activeIn(app.db, thread.id, agentMember.id), false);

  const cascade = agentAuditRows(app.db).find((row) => row.reason === "cascade_from_human");
  assert.ok(cascade, "cascade audit row must exist");
  assert.equal(cascade.action, "channel_agent_removed");
  assert.equal(cascade.targetRef, `${channel.id}:${agentMember.id}`);

  assert.ok(membership.some((event) => event.memberId === agentMember.id && event.member === false));

  const receipt = app.db.prepare(
    "SELECT content FROM message WHERE channel_id=? AND sender_type='system' ORDER BY created_at DESC LIMIT 1",
  ).get(channel.id);
  assert.ok(receipt, "channel receipt must be posted");
  assert.match(receipt.content, /成员乙/);
  assert.match(receipt.content, /「成员Agent」/);
});

test("a member leaving on their own cascades agents with self_left reason", async (t) => {
  const { app, base, channel, member, agentMember, memberToken } = await setup(t);
  await call(base, `/api/channels/${channel.id}/members`, {
    method: "POST", token: memberToken, body: { agentId: agentMember.id },
  });
  const left = await call(base, `/api/channels/${channel.id}/leave`, { method: "POST", token: memberToken });
  assert.equal(left.status, 200);
  assert.equal(activeIn(app.db, channel.id, agentMember.id), false);
  const cascade = agentAuditRows(app.db).find((row) => row.reason === "self_left");
  assert.ok(cascade);
  assert.equal(cascade.targetRef, `${channel.id}:${agentMember.id}`);
  const receipt = app.db.prepare(
    "SELECT content FROM message WHERE channel_id=? AND sender_type='system' ORDER BY created_at DESC LIMIT 1",
  ).get(channel.id);
  assert.match(receipt.content, /「成员Agent」/);
});

test("invited member's agent can address the foreign-owned channel by name, thread and uuid", async (t) => {
  const { app, base, channel, thread, outsider, memberToken, agentMember } = await setup(t);
  const added = await call(base, `/api/channels/${channel.id}/members`, {
    method: "POST", token: memberToken, body: { agentId: agentMember.id },
  });
  assert.equal(added.status, 200);

  // 频道 owner 是群主，Agent 的 owner 域是创建者（被邀请成员）：
  // 名称/线程寻址必须按成员关系放行，与投递侧同口径，否则「收得到 @ 却回不出去」。
  const nameTarget = `#${channel.name}`;
  const threadTarget = `#${channel.name}:${thread.short_id}`;
  for (const target of [nameTarget, threadTarget, channel.id, thread.id]) {
    const history = await call(base, `/internal/agent-api/history?channel=${encodeURIComponent(target)}`, {
      agentId: agentMember.id,
    });
    assert.equal(history.status, 200, `history via ${target}`);
  }
  const members = await call(base, `/internal/agent-api/channel-members?channel=${encodeURIComponent(nameTarget)}`, {
    agentId: agentMember.id,
  });
  assert.equal(members.status, 200);

  const sent = await call(base, "/internal/agent-api/send", {
    method: "POST", agentId: agentMember.id, body: { target: threadTarget, content: "跨 owner 域回复" },
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.state, "sent");

  // 非成员 Agent 仍 404：租户隔离不放松。
  const outsiderAgent = upsertMember(app.db, {
    kind: "agent", name: "outsider_agent", displayName: "旁观Agent", credentialKey: mintAgentToken(53), creatorId: outsider.humanId,
  });
  const foreign = await call(base, `/internal/agent-api/history?channel=${encodeURIComponent(nameTarget)}`, {
    agentId: outsiderAgent.id,
  });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.code, "channel_not_found");

  // 移出频道后名称寻址立即失效。
  await call(base, `/api/channels/${channel.id}/members/${agentMember.id}`, {
    method: "DELETE", token: memberToken,
  });
  const afterRemoval = await call(base, `/internal/agent-api/history?channel=${encodeURIComponent(nameTarget)}`, {
    agentId: agentMember.id,
  });
  assert.equal(afterRemoval.status, 404);
});
