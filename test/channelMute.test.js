import test from "node:test";
import assert from "node:assert/strict";
import { adminToken } from "./authHelper.js";
import { createSession, registerUser } from "../src/auth.js";
import { createChannel } from "../src/channels.js";
import { createApp } from "../src/index.js";
import { mintAgentToken, upsertMember } from "../src/members.js";

async function setup(t) {
  const app = createApp({ dbPath: ":memory:", activityBoardRefreshMs: 600_000, maxAgentHops: 8 });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const owner = registerUser(app.db, {
    email: "owner@example.com", password: "password123", displayName: "群主",
  });
  const target = registerUser(app.db, {
    email: "target@example.com", password: "password123", displayName: "被禁言者",
  });
  const bystander = registerUser(app.db, {
    email: "bystander@example.com", password: "password123", displayName: "旁观成员",
  });
  const agent = upsertMember(app.db, {
    kind: "agent", name: "mute_a", displayName: "mute甲", credentialKey: mintAgentToken(41),
    creatorId: owner.humanId,
  });
  const channel = createChannel(app.db, {
    kind: "public",
    name: "禁言频道",
    ownerId: owner.humanId,
    memberIds: [owner.humanId, target.humanId, bystander.humanId, agent.id],
  });
  return {
    app,
    base,
    channel,
    owner, target, bystander, agent,
    adminToken: adminToken(app),
    ownerToken: createSession(app.db, owner.accountId).token,
    targetToken: createSession(app.db, target.accountId).token,
    bystanderToken: createSession(app.db, bystander.accountId).token,
  };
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

function mutePath(channel, account) {
  return `/api/channels/${channel.id}/members/${account}/mute`;
}

function countAudit(db, action) {
  return db.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action=?").get(action).n;
}

test("owner mutes a human: members view carries mutedAt and audit is written", async (t) => {
  const { app, base, channel, target, ownerToken } = await setup(t);
  const muted = await call(base, mutePath(channel, target.accountId), {
    method: "POST", body: { muted: true }, token: ownerToken,
  });
  assert.equal(muted.status, 200);
  assert.equal(muted.body.muted, true);
  const view = muted.body.humans.find((human) => human.accountId === target.accountId);
  assert.ok(view.mutedAt, "mutedAt should be set");
  assert.equal(countAudit(app.db, "channel_member_muted"), 1);

  const members = await call(base, `/api/channels/${channel.id}/members`, { token: ownerToken });
  assert.equal(members.status, 200);
  assert.ok(members.body.humans.find((human) => human.accountId === target.accountId).mutedAt);
});

test("muted human cannot send in channel or its threads but can still read", async (t) => {
  const { app, base, channel, target, agent, ownerToken, targetToken } = await setup(t);
  // 先由群主 @agent 建一个讨论室，验证禁言沿用到 thread。
  const root = await call(base, `/api/channels/${channel.id}/messages`, {
    method: "POST", body: { content: `@${agent.displayName} 开工`, mentionIds: [agent.id] }, token: ownerToken,
  });
  assert.equal(root.status, 201);
  const thread = root.body.thread;
  assert.ok(thread, "mention should create a thread");

  await call(base, mutePath(channel, target.accountId), { method: "POST", body: { muted: true }, token: ownerToken });
  const inChannel = await call(base, `/api/channels/${channel.id}/messages`, {
    method: "POST", body: { content: "群里说句话" }, token: targetToken,
  });
  assert.equal(inChannel.status, 403);
  assert.equal(inChannel.body.code, "member_muted");
  const inThread = await call(base, `/api/channels/${thread.id}/messages`, {
    method: "POST", body: { content: "讨论室里说句话" }, token: targetToken,
  });
  assert.equal(inThread.status, 403);
  assert.equal(inThread.body.code, "member_muted");
  // 禁言不拦读取：频道与讨论室历史都可见。
  for (const id of [channel.id, thread.id]) {
    const read = await call(base, `/api/channels/${id}/messages`, { token: targetToken });
    assert.equal(read.status, 200);
  }
  // 禁言期间没有写入任何消息。
  const count = app.db.prepare("SELECT COUNT(*) AS n FROM message WHERE sender_id=?").get(target.humanId).n;
  assert.equal(count, 0);
});

test("unmute restores speaking; non-owner and admin cannot mute; owner cannot be muted", async (t) => {
  const { app, base, channel, owner, target, bystander, ownerToken, targetToken, bystanderToken, adminToken: admin } = await setup(t);
  // 非群主（普通成员 / admin）一律 403：禁言是群主专属。
  for (const token of [bystanderToken, admin]) {
    const denied = await call(base, mutePath(channel, target.accountId), {
      method: "POST", body: { muted: true }, token,
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, "channel_owner_required");
  }
  // 群主自己不可被禁言。
  const ownerDenied = await call(base, mutePath(channel, owner.accountId), {
    method: "POST", body: { muted: true }, token: ownerToken,
  });
  assert.equal(ownerDenied.status, 400);
  assert.equal(ownerDenied.body.code, "owner_cannot_be_muted");
  // 参数校验与陌生账号。
  const badBody = await call(base, mutePath(channel, target.accountId), {
    method: "POST", body: { muted: "yes" }, token: ownerToken,
  });
  assert.equal(badBody.status, 400);
  assert.equal(badBody.body.code, "invalid_muted");
  const stranger = await call(base, mutePath(channel, "no-such-account"), {
    method: "POST", body: { muted: true }, token: ownerToken,
  });
  assert.equal(stranger.status, 404);

  // 禁言 → 发言 403 → 解除 → 发言恢复。
  await call(base, mutePath(channel, target.accountId), { method: "POST", body: { muted: true }, token: ownerToken });
  const blocked = await call(base, `/api/channels/${channel.id}/messages`, {
    method: "POST", body: { content: "说句话" }, token: targetToken,
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, "member_muted");
  const read = await call(base, `/api/channels/${channel.id}/messages`, { token: targetToken });
  assert.equal(read.status, 200);

  const unmuted = await call(base, mutePath(channel, target.accountId), {
    method: "POST", body: { muted: false }, token: ownerToken,
  });
  assert.equal(unmuted.status, 200);
  assert.equal(unmuted.body.humans.find((human) => human.accountId === target.accountId).mutedAt, null);
  assert.equal(countAudit(app.db, "channel_member_unmuted"), 1);
  const restored = await call(base, `/api/channels/${channel.id}/messages`, {
    method: "POST", body: { content: "回来了" }, token: targetToken,
  });
  assert.equal(restored.status, 201);
});
