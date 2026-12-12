import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSession, registerUser } from "../src/auth.js";
import { addChannelMember, createChannel, createThread } from "../src/channels.js";
import { createApp } from "../src/index.js";
import { appendHumanMessage } from "../src/messages.js";

async function setup(t) {
  const attachmentDir = await mkdtemp(path.join(os.tmpdir(), "agora-share-attachments-"));
  const app = createApp({ dbPath: ":memory:", attachmentDir, activityBoardRefreshMs: 600_000 });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await app.close();
    await rm(attachmentDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const owner = registerUser(app.db, { email: "owner@example.com", password: "password123", displayName: "群主" });
  const member = registerUser(app.db, { email: "member@example.com", password: "password123", displayName: "成员" });
  const outsider = registerUser(app.db, { email: "outsider@example.com", password: "password123", displayName: "路人" });
  const channel = createChannel(app.db, {
    kind: "public",
    name: "分享频道",
    ownerId: owner.humanId,
    memberIds: [owner.humanId, member.humanId],
  });
  const other = createChannel(app.db, {
    kind: "public",
    name: "另一个频道",
    ownerId: owner.humanId,
    memberIds: [owner.humanId],
  });
  return {
    app,
    base,
    channel,
    other,
    owner,
    member,
    outsider,
    ownerToken: createSession(app.db, owner.accountId).token,
    memberToken: createSession(app.db, member.accountId).token,
    outsiderToken: createSession(app.db, outsider.accountId).token,
  };
}

async function call(base, route, { method = "GET", body, token, form } = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: {
      ...token ? { Authorization: `Bearer ${token}` } : {},
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
    },
    body: form || (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    text,
    body: text && response.headers.get("content-type")?.includes("application/json")
      ? JSON.parse(text) : null,
  };
}

function message(app, channel, sender, content) {
  return appendHumanMessage(app.db, {
    channel, senderId: sender.humanId, senderType: "human", content,
  }).message;
}

function shareTokenFrom(url) {
  const match = new URL(url).pathname.match(/^\/app\/share\/([A-Za-z0-9_-]+)$/);
  assert.ok(match, `unexpected share url ${url}`);
  return match[1];
}

function shareRows(app, channelId) {
  return app.db.prepare("SELECT * FROM channel_share WHERE channel_id=?").all(channelId);
}

function auditActions(app) {
  return app.db.prepare("SELECT action FROM admin_audit ORDER BY created_at, rowid").all().map((row) => row.action);
}

test("share create stores a digest, is idempotent while active, and non-members can read", async (t) => {
  const { app, base, channel, owner, ownerToken, outsiderToken, outsider } = await setup(t);
  message(app, channel, owner, "hello");

  const created = await call(base, `/api/channels/${channel.id}/shares`, { method: "POST", token: ownerToken });
  assert.equal(created.status, 201);
  assert.match(created.body.share.url, /^http:\/\/.+\/app\/share\/[A-Za-z0-9_-]{43}$/);
  assert.equal(created.body.share.canRevoke, true);
  assert.equal(created.body.share.createdBy.displayName, "群主");

  const token = shareTokenFrom(created.body.share.url);
  const [row] = shareRows(app, channel.id);
  assert.equal(row.token_hash, crypto.createHash("sha256").update(token).digest("hex"));
  assert.equal(row.token, token);

  const again = await call(base, `/api/channels/${channel.id}/shares`, { method: "POST", token: ownerToken });
  assert.equal(again.status, 200);
  assert.equal(again.body.reused, true);
  assert.equal(again.body.share.url, created.body.share.url);
  assert.equal(shareRows(app, channel.id).length, 1, "re-sharing must not append rows");

  // 未登录 → 401；登录但非成员 → 只读可看，且不会被加进成员表。
  const anonymous = await call(base, `/api/shares/${token}`);
  assert.equal(anonymous.status, 401);

  const viewed = await call(base, `/api/shares/${token}`, { token: outsiderToken });
  assert.equal(viewed.status, 200);
  assert.equal(viewed.body.readOnly, true);
  assert.equal(viewed.body.channel.id, channel.id);
  assert.equal(viewed.body.member, false);
  assert.ok(viewed.body.messages.some((item) => item.content === "hello"));
  const membership = app.db.prepare(
    "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND member_id=?",
  ).get(channel.id, outsider.humanId);
  assert.equal(membership, undefined, "opening a share link must not grant membership");

  // token 只有读能力：没有分享写接口，频道写接口仍按成员资格拦截。
  assert.equal((await call(base, `/api/shares/${token}`, { method: "POST", token: outsiderToken })).status, 404);
  const post = await call(base, `/api/channels/${channel.id}/messages`, {
    method: "POST", token: outsiderToken, body: { content: "should fail" },
  });
  assert.equal(post.status, 403);
  assert.equal(post.body.code, "channel_membership_required");

  // 非成员不能查看/生成分享链接。
  const listAsOutsider = await call(base, `/api/channels/${channel.id}/shares`, { token: outsiderToken });
  assert.equal(listAsOutsider.status, 403);
  assert.deepEqual(auditActions(app).filter((action) => action.startsWith("channel_share")), ["channel_share_created"]);
});

test("only sharer, channel owner or admin can stop sharing; re-share rotates the same row", async (t) => {
  const { app, base, channel, ownerToken, memberToken, outsiderToken } = await setup(t);
  const created = await call(base, `/api/channels/${channel.id}/shares`, { method: "POST", token: memberToken });
  const shareId = created.body.share.id;
  const oldToken = shareTokenFrom(created.body.share.url);

  const byOutsider = await call(base, `/api/channels/${channel.id}/shares/${shareId}`, {
    method: "DELETE", token: outsiderToken,
  });
  assert.equal(byOutsider.status, 403, "non-members have no channel access at all");

  // owner 可以停掉成员创建的链接。
  const stopped = await call(base, `/api/channels/${channel.id}/shares/${shareId}`, {
    method: "DELETE", token: ownerToken,
  });
  assert.equal(stopped.status, 200);
  assert.equal((await call(base, `/api/shares/${oldToken}`, { token: outsiderToken })).status, 404);

  const rows = shareRows(app, channel.id);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].revoked_at);

  const recreated = await call(base, `/api/channels/${channel.id}/shares`, { method: "POST", token: ownerToken });
  assert.equal(recreated.status, 201);
  assert.equal(recreated.body.share.id, shareId, "re-share reuses the row");
  const newToken = shareTokenFrom(recreated.body.share.url);
  assert.notEqual(newToken, oldToken);
  assert.equal(shareRows(app, channel.id).length, 1, "stop + re-share must stay at one row");
  assert.equal((await call(base, `/api/shares/${oldToken}`, { token: outsiderToken })).status, 404);
  assert.equal((await call(base, `/api/shares/${newToken}`, { token: outsiderToken })).status, 200);

  const actions = auditActions(app).filter((action) => action.startsWith("channel_share"));
  assert.deepEqual(actions, ["channel_share_created", "channel_share_revoked", "channel_share_created"]);
});

test("thread shares include the root message and paginate messages", async (t) => {
  const { app, base, channel, outsiderToken } = await setup(t);
  const member = registerUser(app.db, { email: "threader@example.com", password: "password123", displayName: "线程人" });
  addChannelMember(app.db, channel.id, member.humanId);
  const memberToken = createSession(app.db, member.accountId).token;
  const root = message(app, channel, member, "线程根消息");
  const thread = createThread(app.db, channel.id, root.id);
  for (const content of ["第一条", "第二条", "第三条"]) message(app, thread, member, content);

  const created = await call(base, `/api/channels/${thread.id}/shares`, { method: "POST", token: memberToken });
  assert.equal(created.status, 201);
  const token = shareTokenFrom(created.body.share.url);

  const viewed = await call(base, `/api/shares/${token}`, { token: outsiderToken });
  assert.equal(viewed.status, 200);
  assert.equal(viewed.body.channel.kind, "thread");
  assert.equal(viewed.body.parent.id, channel.id);
  assert.equal(viewed.body.rootMessage.content, "线程根消息");
  assert.deepEqual(viewed.body.messages.map((item) => item.content), ["第一条", "第二条", "第三条"]);

  const page = await call(base, `/api/shares/${token}/messages?limit=2`, { token: outsiderToken });
  assert.equal(page.status, 200);
  assert.equal(page.body.messages.length, 2);
  const older = await call(
    base,
    `/api/shares/${token}/messages?limit=2&before=${page.body.messages[0].seq}`,
    { token: outsiderToken },
  );
  assert.equal(older.status, 200);
  assert.deepEqual(older.body.messages.map((item) => item.content), ["第一条"]);
  assert.equal(older.body.has_older, false);
});

test("attachments are readable through a share only when linked to the shared channel", async (t) => {
  const { base, channel, other, ownerToken, outsiderToken } = await setup(t);
  async function upload(channelId, filename, content) {
    const form = new FormData();
    form.append("file", new Blob([content], { type: "text/plain" }), filename);
    form.append("channelId", channelId);
    return call(base, "/api/attachments", { method: "POST", token: ownerToken, form });
  }
  const shared = await upload(channel.id, "shared.txt", "shared payload");
  const foreign = await upload(other.id, "foreign.txt", "foreign payload");
  assert.equal(shared.status, 201);
  assert.equal(foreign.status, 201);

  const sent = await call(base, `/api/channels/${channel.id}/messages`, {
    method: "POST", token: ownerToken,
    body: { content: "with file", attachmentIds: [shared.body.id] },
  });
  assert.equal(sent.status, 201);

  const share = await call(base, `/api/channels/${channel.id}/shares`, { method: "POST", token: ownerToken });
  const token = shareTokenFrom(share.body.share.url);

  // 不带 share token 时非成员无权限；带分享 token 且附件属于分享会话才可下载。
  assert.equal((await call(base, `/api/attachments/${shared.body.id}`, { token: outsiderToken })).status, 404);
  const allowed = await call(base, `/api/attachments/${shared.body.id}?share=${token}`, { token: outsiderToken });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.text, "shared payload");
  const denied = await call(base, `/api/attachments/${foreign.body.id}?share=${token}`, { token: outsiderToken });
  assert.equal(denied.status, 404);
  // 撤销后 token 立即失效。
  await call(base, `/api/channels/${channel.id}/shares/${share.body.share.id}`, {
    method: "DELETE", token: ownerToken,
  });
  assert.equal((await call(base, `/api/attachments/${shared.body.id}?share=${token}`, { token: outsiderToken })).status, 404);
});

test("share SSE replays and streams only messages from the shared channel", async (t) => {
  const { app, base, channel, other, owner, ownerToken, outsiderToken } = await setup(t);
  message(app, channel, owner, "已有消息");
  message(app, other, owner, "别的频道");
  const share = await call(base, `/api/channels/${channel.id}/shares`, { method: "POST", token: ownerToken });
  const token = shareTokenFrom(share.body.share.url);

  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(`${base}/api/shares/${token}/events?since=0`, {
    headers: { Authorization: `Bearer ${outsiderToken}` },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    if (buffer.includes("已有消息")) break;
  }
  assert.ok(buffer.includes(": connected"));
  assert.ok(!buffer.includes("别的频道"), "shared SSE must not leak other channels");
  controller.abort();
  await reader.cancel().catch(() => {});
});
