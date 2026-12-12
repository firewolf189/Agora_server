import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createSession, registerUser } from "../src/auth.js";
import { createChannel } from "../src/channels.js";
import { createApp } from "../src/index.js";
import { mintAgentToken, upsertMember } from "../src/members.js";

// 回归：被邀请人在讨论室（thread）里 @ 不到其他人类。
// 根因是 members API 只对 public/private 返回 humans，thread 恒为 []，
// 前端 @ 补全在讨论室里只剩自己。thread 成员随父频道双向同步，应与主频道同口径。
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
  const invitee = registerUser(app.db, {
    email: "invitee@example.com", password: "password123", displayName: "被邀请人",
  });
  const agent = upsertMember(app.db, {
    kind: "agent", name: "thread_a", displayName: "讨论甲", credentialKey: mintAgentToken(42),
    creatorId: owner.humanId,
  });
  const channel = createChannel(app.db, {
    kind: "public",
    name: "共享群",
    ownerId: owner.humanId,
    memberIds: [owner.humanId, invitee.humanId, agent.id],
  });
  return {
    app,
    base,
    channel,
    owner, invitee, agent,
    ownerToken: createSession(app.db, owner.accountId).token,
    inviteeToken: createSession(app.db, invitee.accountId).token,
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

test("thread members API returns the same humans as the parent channel, for invitees too", async (t) => {
  const { base, channel, owner, invitee, agent, ownerToken, inviteeToken } = await setup(t);
  // 群主 @agent 建讨论室。
  const root = await call(base, `/api/channels/${channel.id}/messages`, {
    method: "POST", body: { content: `@${agent.displayName} 开工`, mentionIds: [agent.id] }, token: ownerToken,
  });
  assert.equal(root.status, 201);
  const thread = root.body.thread;
  assert.ok(thread, "mention should create a thread");

  // 被邀请人视角：主频道与讨论室的人类列表一致（群主 + 自己）。
  for (const id of [channel.id, thread.id]) {
    const members = await call(base, `/api/channels/${id}/members`, { token: inviteeToken });
    assert.equal(members.status, 200);
    const ids = members.body.humans.map((human) => human.id).sort();
    assert.deepEqual(ids, [owner.humanId, invitee.humanId].sort());
    const ownerView = members.body.humans.find((human) => human.id === owner.humanId);
    assert.equal(ownerView.role, "owner");
    assert.equal(ownerView.displayName, "群主");
  }
});

test("invitee can @ the owner inside a thread and the human mention is recognised", async (t) => {
  const { app, base, channel, owner, agent, ownerToken, inviteeToken } = await setup(t);
  const root = await call(base, `/api/channels/${channel.id}/messages`, {
    method: "POST", body: { content: `@${agent.displayName} 开工`, mentionIds: [agent.id] }, token: ownerToken,
  });
  const thread = root.body.thread;

  const reply = await call(base, `/api/channels/${thread.id}/messages`, {
    method: "POST", body: { content: "@群主 看一下这个结论" }, token: inviteeToken,
  });
  assert.equal(reply.status, 201);
  // 人类提及被解析为规范显示名，且不会误触发 agent 自动路由。
  assert.ok(reply.body.message.content.includes("@群主"));
  assert.equal(reply.body.fanout.length, 0);
  const stored = app.db.prepare("SELECT mentions_json FROM message WHERE id=?").get(reply.body.message.id);
  assert.deepEqual(JSON.parse(stored.mentions_json), [owner.humanId]);
  const unread = await call(base, "/api/unread", { token: ownerToken });
  assert.equal(unread.status, 200);
  assert.ok(unread.body.mentions.some((item) => item.messageId === reply.body.message.id));
  const read = await call(base, `/api/channels/${thread.id}/read`, {
    method: "POST", body: { seq: reply.body.message.seq }, token: ownerToken,
  });
  assert.equal(read.status, 200);
  const history = await call(base, "/api/mentions", { token: ownerToken });
  assert.ok(history.body.mentions.some((item) => item.messageId === reply.body.message.id));
  const after = await call(base, "/api/unread", { token: ownerToken });
  assert.ok(!after.body.mentions.some((item) => item.messageId === reply.body.message.id));
});

test("channel owner can keep or remove invited agents, but cannot add unrelated agents", async (t) => {
  const { app, base, channel, agent, invitee, ownerToken, inviteeToken } = await setup(t);
  const guest = upsertMember(app.db, {
    kind: "agent", name: "guest_agent", creatorId: invitee.humanId, credentialKey: mintAgentToken(43),
  });
  const path = `/api/channels/${channel.id}`;
  const patch = (agentIds) => call(base, path, { method: "PATCH", body: { agentIds }, token: ownerToken });
  assert.equal((await patch([agent.id, guest.id])).status, 400);
  assert.equal((await call(base, `${path}/members`, {
    method: "POST", body: { agentId: guest.id }, token: inviteeToken,
  })).status, 200);
  const kept = await patch([agent.id, guest.id]);
  assert.equal(kept.status, 200);
  assert.ok(kept.body.agents.some(({ id }) => id === guest.id));
  const removed = await patch([agent.id]);
  assert.equal(removed.status, 200);
  assert.ok(!removed.body.agents.some(({ id }) => id === guest.id));
});

test("uploaded avatar is served as an image and survives a channel update", async (t) => {
  const { base, channel, ownerToken, inviteeToken } = await setup(t);
  const bytes = await readFile(new URL("../web/public/avatars/avada_qun1.png", import.meta.url));
  const data = new FormData();
  data.set("file", new Blob([bytes], { type: "image/png" }), "group.png");
  assert.equal((await fetch(`${base}/api/avatars`, { method: "POST", body: data })).status, 401);
  const uploaded = await fetch(`${base}/api/avatars`, {
    method: "POST", body: data, headers: { Authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(uploaded.status, 201);
  const { url } = await uploaded.json();
  const preview = await fetch(`${base}${url}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), bytes);
  const head = await fetch(`${base}${url}`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(bytes.length));
  const path = `/api/channels/${channel.id}`;
  assert.equal((await call(base, path, { method: "PATCH", body: { avatarUrl: url }, token: inviteeToken })).status, 403);
  const saved = await call(base, path, { method: "PATCH", body: { avatarUrl: url }, token: ownerToken });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.channel.avatarUrl, url);
  const renamed = await call(base, path, { method: "PATCH", body: { description: "updated" }, token: ownerToken });
  assert.equal(renamed.body.channel.avatarUrl, url);
});