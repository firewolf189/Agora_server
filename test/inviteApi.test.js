import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { adminToken } from "./authHelper.js";
import { createSession, registerUser } from "../src/auth.js";
import { addChannelMember, createChannel, createThread } from "../src/channels.js";
import { config } from "../src/config.js";
import { migrate, openDatabase } from "../src/db.js";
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

  const member = registerUser(app.db, {
    email: "member@example.com", password: "password123", displayName: "协作成员",
  });
  const outsider = registerUser(app.db, {
    email: "outsider@example.com", password: "password123", displayName: "新来的",
  });
  const outsider2 = registerUser(app.db, {
    email: "outsider2@example.com", password: "password123", displayName: "第二位",
  });
  const outsider3 = registerUser(app.db, {
    email: "outsider3@example.com", password: "password123", displayName: "第三位",
  });
  const agentA = upsertMember(app.db, {
    kind: "agent", name: "invite_a", displayName: "研发甲", credentialKey: mintAgentToken(31),
    creatorId: config.humanId,
  });
  const agentB = upsertMember(app.db, {
    kind: "agent", name: "invite_b", displayName: "研发乙", credentialKey: mintAgentToken(32),
    creatorId: config.humanId,
  });
  const channel = createChannel(app.db, {
    kind: "public",
    name: "邀请频道",
    ownerId: config.humanId,
    memberIds: [config.humanId, member.humanId, agentA.id, agentB.id],
  });
  return {
    app,
    base,
    channel,
    member, outsider, outsider2, outsider3, agentA, agentB,
    adminToken: adminToken(app),
    memberToken: createSession(app.db, member.accountId).token,
    outsiderToken: createSession(app.db, outsider.accountId).token,
    outsider2Token: createSession(app.db, outsider2.accountId).token,
    outsider3Token: createSession(app.db, outsider3.accountId).token,
  };
}

async function call(base, path, { method = "GET", body, token, agent } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...token ? { Authorization: `Bearer ${token}` } : {},
      ...agent ? { "X-Agent-Id": agent.id } : {},
    },
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function countAudit(db, action) {
  return db.prepare("SELECT COUNT(*) AS n FROM admin_audit WHERE action=?").get(action).n;
}

test("invite create stores token for re-copy and returns join URL", async (t) => {
  const { app, base, channel, adminToken: token } = await setup(t);

  const created = await call(base, `/api/channels/${channel.id}/invites`, {
    method: "POST", token, body: { note: "拉新同学", expiresInDays: 3 },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.invite.state, "active");
  assert.equal(created.body.invite.maxUses, null);
  assert.equal(created.body.invite.usedCount, 0);
  const url = new URL(created.body.url);
  assert.match(url.pathname, /^\/app\/join\/[A-Za-z0-9_-]{40,}$/);
  assert.equal(url.searchParams.get("utm_source"), "invite");
  assert.equal(url.searchParams.get("utm_medium"), "channel");
  assert.equal(url.searchParams.get("utm_campaign"), channel.id);
  const plainToken = url.pathname.split("/").pop();

  const row = app.db.prepare("SELECT * FROM channel_invite WHERE id=?").get(created.body.invite.id);
  assert.equal(row.token_hash, crypto.createHash("sha256").update(plainToken).digest("hex"));
  // v23 起明文 token 落库：已有邀请列表要能再次复制同一条链接。
  assert.equal(row.token, plainToken);
  const auditRow = app.db.prepare(
    "SELECT * FROM admin_audit WHERE action='channel_invite_created' ORDER BY created_at DESC",
  ).get();
  assert.equal(auditRow.target, "channel");
  assert.equal(auditRow.target_ref, `${channel.id}:${created.body.invite.id}`);
  assert.equal(auditRow.reason, "拉新同学");

  const list = await call(base, `/api/channels/${channel.id}/invites`, { token });
  assert.equal(list.status, 200);
  assert.equal(list.body.invites.length, 1);
  assert.equal(list.body.invites[0].id, created.body.invite.id);
  assert.equal(list.body.invites[0].url, created.body.url, "reopen dialog must recover the same link");

  const preview = await call(base, `/api/invites/${plainToken}`, { token });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.channel.id, channel.id);
  assert.equal(preview.body.alreadyMember, true);
});

test("accept handles success, revoked, expired, exhausted and already-member branches", async (t) => {
  const { app, base, channel, adminToken: token, outsiderToken, outsider2Token, outsider3Token, memberToken } = await setup(t);

  const fresh = await call(base, `/api/channels/${channel.id}/invites`, { method: "POST", token, body: {} });
  const freshPath = new URL(fresh.body.url).pathname.replace("/app/join/", "/api/invites/") + "/accept";
  const joined = await call(base, freshPath, { method: "POST", token: outsiderToken });
  assert.equal(joined.status, 200);
  assert.equal(joined.body.joined, true);
  const members = await call(base, `/api/channels/${channel.id}/members`, { token: outsiderToken });
  assert.equal(members.status, 200);
  assert.ok(members.body.humans.some((human) => human.name === "outsider@example.com"));
  const listed = await call(base, "/api/channels", { token: outsiderToken });
  const view = listed.body.channels.find((item) => item.id === channel.id);
  assert.equal(view.memberCount, 5, "memberCount counts humans + agents (4 seeded + accepted human)");

  // 已是成员：幂等成功且不消耗次数。
  const again = await call(base, freshPath, { method: "POST", token: outsiderToken });
  assert.equal(again.status, 200);
  assert.equal(again.body.joined, false);
  const inviteRow = app.db.prepare(
    "SELECT used_count FROM channel_invite WHERE id=?",
  ).get(fresh.body.invite.id);
  assert.equal(inviteRow.used_count, 1);

  // 一次性链接耗尽。
  const oneTime = await call(base, `/api/channels/${channel.id}/invites`, {
    method: "POST", token, body: { oneTime: true },
  });
  const oneTimePath = new URL(oneTime.body.url).pathname.replace("/app/join/", "/api/invites/") + "/accept";
  const firstJoin = await call(base, oneTimePath, { method: "POST", token: outsider2Token });
  assert.equal(firstJoin.status, 200);
  assert.equal(firstJoin.body.joined, true);
  const exhausted = await call(base, oneTimePath, { method: "POST", token: outsider3Token });
  assert.equal(exhausted.status, 400);
  assert.equal(exhausted.body.code, "invite_exhausted");

  // 撤销。
  const toRevoke = await call(base, `/api/channels/${channel.id}/invites`, { method: "POST", token, body: {} });
  const revokePath = new URL(toRevoke.body.url).pathname.replace("/app/join/", "/api/invites/") + "/accept";
  const revokedAt = await call(base, `/api/channels/${channel.id}/invites/${toRevoke.body.invite.id}`, {
    method: "DELETE", token,
  });
  assert.equal(revokedAt.status, 200);
  const revoked = await call(base, revokePath, { method: "POST", token: outsider3Token });
  assert.equal(revoked.status, 400);
  assert.equal(revoked.body.code, "invite_revoked");

  // 过期。
  const toExpire = await call(base, `/api/channels/${channel.id}/invites`, { method: "POST", token, body: {} });
  app.db.prepare("UPDATE channel_invite SET expires_at=? WHERE id=?")
    .run(new Date(Date.now() - 1000).toISOString(), toExpire.body.invite.id);
  const expirePath = new URL(toExpire.body.url).pathname.replace("/app/join/", "/api/invites/") + "/accept";
  const expired = await call(base, expirePath, { method: "POST", token: outsider3Token });
  assert.equal(expired.status, 400);
  assert.equal(expired.body.code, "invite_expired");

  // 已是成员的人点预览链接：alreadyMember=true。
  const preview = await call(base, `/api/invites/${new URL(fresh.body.url).pathname.split("/").pop()}`, { token: memberToken });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.alreadyMember, true);
});

test("invite management is owner-only, channel-kind limited, and audited", async (t) => {
  const { app, base, channel, adminToken: token, memberToken, outsiderToken } = await setup(t);

  const denied = await call(base, `/api/channels/${channel.id}/invites`, {
    method: "POST", token: memberToken, body: {},
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, "channel_owner_required");

  const created = await call(base, `/api/channels/${channel.id}/invites`, { method: "POST", token, body: {} });
  const deniedRevoke = await call(base, `/api/channels/${channel.id}/invites/${created.body.invite.id}`, {
    method: "DELETE", token: memberToken,
  });
  assert.equal(deniedRevoke.status, 403);
  assert.equal(deniedRevoke.body.code, "channel_owner_required");

  const dm = createChannel(app.db, {
    kind: "dm", name: "dm:aaa:bbb", ownerId: config.humanId, memberIds: [config.humanId],
  });
  const dmDenied = await call(base, `/api/channels/${dm.id}/invites`, { method: "POST", token, body: {} });
  assert.equal(dmDenied.status, 400);
  assert.equal(dmDenied.body.code, "invalid_channel_kind");

  const okRevoke = await call(base, `/api/channels/${channel.id}/invites/${created.body.invite.id}`, {
    method: "DELETE", token,
  });
  assert.equal(okRevoke.status, 200);
  assert.equal(countAudit(app.db, "channel_invite_created"), 1);
  assert.equal(countAudit(app.db, "channel_invite_revoked"), 1);

  const unknown = await call(base, "/api/invites/not-a-real-token", { token: outsiderToken });
  assert.equal(unknown.status, 404);
});

test("owner cannot leave; member leave removes access and signals membership", async (t) => {
  const { app, base, channel, adminToken: token, memberToken, member } = await setup(t);

  const ownerLeave = await call(base, `/api/channels/${channel.id}/leave`, { method: "POST", token });
  assert.equal(ownerLeave.status, 400);
  assert.equal(ownerLeave.body.code, "owner_cannot_leave");

  const events = [];
  const onMembership = (payload) => events.push(payload);
  app.hub.events.on("channel.membership", onMembership);
  t.after(() => app.hub.events.off("channel.membership", onMembership));
  const membersChanged = [];
  const onMembersChanged = (payload) => membersChanged.push(payload);
  app.hub.events.on("channel.members.changed", onMembersChanged);
  t.after(() => app.hub.events.off("channel.members.changed", onMembersChanged));

  const left = await call(base, `/api/channels/${channel.id}/leave`, { method: "POST", token: memberToken });
  assert.equal(left.status, 200);
  assert.equal(left.body.left, true);
  assert.ok(events.some((event) => event.memberId === member.humanId && event.member === false));
  assert.ok(membersChanged.some((event) => event.channelId === channel.id));

  const after = await call(base, `/api/channels/${channel.id}/messages?limit=10`, { token: memberToken });
  assert.equal(after.status, 403);
  assert.equal(after.body.code, "channel_membership_required");
});

test("owner removes a human member, invalidating channel and thread access with audit", async (t) => {
  const { app, base, channel, adminToken: token, memberToken, member } = await setup(t);
  const thread = createThread(app.db, channel.id, "root-message-1");

  const noReason = await call(base, `/api/channels/${channel.id}/members/${member.accountId}`, {
    method: "DELETE", token, body: {},
  });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "reason_required");

  const self = await call(base, `/api/channels/${channel.id}/members/${app.db.prepare(
    "SELECT id FROM account WHERE member_id=?",
  ).get(config.humanId).id}`, {
    method: "DELETE", token, body: { reason: "handoff" },
  });
  assert.equal(self.status, 400);
  assert.equal(self.body.code, "owner_cannot_be_removed");

  const events = [];
  const onMembership = (payload) => events.push(payload);
  app.hub.events.on("channel.membership", onMembership);
  t.after(() => app.hub.events.off("channel.membership", onMembership));
  const membersChanged = [];
  const onMembersChanged = (payload) => membersChanged.push(payload);
  app.hub.events.on("channel.members.changed", onMembersChanged);
  t.after(() => app.hub.events.off("channel.members.changed", onMembersChanged));

  const removed = await call(base, `/api/channels/${channel.id}/members/${member.accountId}`, {
    method: "DELETE", token, body: { reason: "违反群规" },
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.removed, member.accountId);
  assert.ok(!removed.body.humans.some((human) => human.name === "member@example.com"));
  assert.ok(events.some((event) => event.memberId === member.humanId && event.member === false));
  assert.ok(membersChanged.some((event) => event.channelId === channel.id));
  const afterRemoval = await call(base, "/api/channels", { token });
  assert.equal(
    afterRemoval.body.channels.find((item) => item.id === channel.id).memberCount,
    3,
    "removal lowers memberCount (owner + 2 agents remain)",
  );

  const channelRow = app.db.prepare(
    "SELECT left_at FROM channel_member WHERE channel_id=? AND member_id=?",
  ).get(channel.id, member.humanId);
  assert.ok(channelRow.left_at);
  const threadRow = app.db.prepare(
    "SELECT left_at FROM channel_member WHERE channel_id=? AND member_id=?",
  ).get(thread.id, member.humanId);
  assert.ok(threadRow.left_at);

  const messages = await call(base, `/api/channels/${channel.id}/messages?limit=10`, { token: memberToken });
  assert.equal(messages.status, 403);
  const threadMessages = await call(base, `/api/channels/${thread.id}/messages?limit=10`, { token: memberToken });
  assert.equal(threadMessages.status, 403);

  const auditRow = app.db.prepare(
    "SELECT * FROM admin_audit WHERE action='channel_member_removed' ORDER BY created_at DESC",
  ).get();
  assert.equal(auditRow.target_ref, channel.id);
  assert.equal(auditRow.reason, "违反群规");

  const nonOwner = await call(base, `/api/channels/${channel.id}/members/${member.accountId}`, {
    method: "DELETE", token: memberToken, body: { reason: "x" },
  });
  assert.equal(nonOwner.status, 403);
});

test("task assignee resolves within channel members and rejects ambiguous handles", async (t) => {
  const { app, base, channel, agentA, agentB } = await setup(t);
  // 人类成员的名字不参与 Agent 的 mention_key 唯一索引，允许重名；
  // 群里出现两个同名成员时指派必须 409。
  const dupA = registerUser(app.db, {
    email: "dup-a@example.com", password: "password123", displayName: "重名成员",
  });
  const dupB = registerUser(app.db, {
    email: "dup-b@example.com", password: "password123", displayName: "重名成员",
  });
  addChannelMember(app.db, channel.id, dupA.humanId);
  addChannelMember(app.db, channel.id, dupB.humanId);

  const ok = await call(base, "/internal/agent-api/tasks", {
    method: "POST", agent: agentA, body: { channel: channel.id, assignee: "@研发乙", tasks: [{ title: "派给研发乙" }] },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.tasks[0].status, "in_progress");
  assert.equal(ok.body.tasks[0].claimedByName, "invite_b");

  const ambiguous = await call(base, "/internal/agent-api/tasks", {
    method: "POST", agent: agentA, body: { channel: channel.id, assignee: "@重名成员", tasks: [{ title: "重名任务" }] },
  });
  assert.equal(ambiguous.status, 409);
  assert.equal(ambiguous.body.code, "ambiguous_assignee");

  const missing = await call(base, "/internal/agent-api/tasks", {
    method: "POST", agent: agentB, body: { channel: channel.id, assignee: "@不存在", tasks: [{ title: "无人任务" }] },
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, "assignee_not_found");
});

test("system #ALL channel cannot be invited into or joined through an invite", async (t) => {
  const { app, base, adminToken: token, outsiderToken } = await setup(t);
  const all = app.db.prepare("SELECT id FROM channel WHERE name='ALL' AND kind='public'").get();

  const denied = await call(base, `/api/channels/${all.id}/invites`, {
    method: "POST", token, body: {},
  });
  assert.equal(denied.status, 400);
  assert.equal(denied.body.code, "invalid_channel_kind");
  const deniedList = await call(base, `/api/channels/${all.id}/invites`, { token });
  assert.equal(deniedList.status, 400);
  assert.equal(deniedList.body.code, "invalid_channel_kind");
  const deniedRevoke = await call(base, `/api/channels/${all.id}/invites/whatever`, {
    method: "DELETE", token,
  });
  assert.equal(deniedRevoke.status, 400);
  assert.equal(deniedRevoke.body.code, "invalid_channel_kind");

  // 修复前遗留的 #ALL 邀请：预览与接受都必须拦截，不能把外部账号带进别人的 #ALL。
  const legacyToken = crypto.randomBytes(32).toString("base64url");
  app.db.prepare(
    `INSERT INTO channel_invite
       (id, channel_id, token_hash, created_by_id, note, created_at, expires_at, max_uses, used_count)
     VALUES (?,?,?,?,?,?,?,NULL,0)`,
  ).run(
    crypto.randomUUID(), all.id,
    crypto.createHash("sha256").update(legacyToken).digest("hex"),
    config.humanId, "legacy", new Date().toISOString(),
    new Date(Date.now() + 3600_000).toISOString(),
  );
  const preview = await call(base, `/api/invites/${legacyToken}`, { token: outsiderToken });
  assert.equal(preview.status, 400);
  assert.equal(preview.body.code, "invalid_channel_kind");
  const accepted = await call(base, `/api/invites/${legacyToken}/accept`, {
    method: "POST", token: outsiderToken,
  });
  assert.equal(accepted.status, 400);
  assert.equal(accepted.body.code, "invalid_channel_kind");
  const joined = app.db.prepare(
    "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND left_at IS NULL AND member_id IN (SELECT id FROM member WHERE kind='human')",
  ).get(all.id);
  assert.ok(joined, "#ALL still keeps its seeded human membership only");
  const used = app.db.prepare("SELECT used_count FROM channel_invite WHERE token_hash=?").get(
    crypto.createHash("sha256").update(legacyToken).digest("hex"),
  );
  assert.equal(used.used_count, 0, "rejected accept must not consume the legacy invite");
});

test("rate limits: 20 invite creates per hour, 60 accepts per hour", async (t) => {
  const first = await setup(t);
  for (let index = 0; index < 20; index += 1) {
    const created = await call(first.base, `/api/channels/${first.channel.id}/invites`, {
      method: "POST", token: first.adminToken, body: {},
    });
    assert.equal(created.status, 201);
  }
  const limited = await call(first.base, `/api/channels/${first.channel.id}/invites`, {
    method: "POST", token: first.adminToken, body: {},
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, "rate_limited");

  // 独立 app 实例隔离创建限流，专测接受限流（同 IP 60/h）。
  const second = await setup(t);
  const invite = await call(second.base, `/api/channels/${second.channel.id}/invites`, {
    method: "POST", token: second.adminToken, body: {},
  });
  const acceptPath = new URL(invite.body.url).pathname.replace("/app/join/", "/api/invites/") + "/accept";
  for (let index = 0; index < 60; index += 1) {
    const accepted = await call(second.base, acceptPath, { method: "POST", token: second.outsiderToken });
    assert.equal(accepted.status, 200, `accept #${index + 1}`);
  }
  const acceptLimited = await call(second.base, acceptPath, { method: "POST", token: second.outsiderToken });
  assert.equal(acceptLimited.status, 429);
  assert.equal(acceptLimited.body.code, "rate_limited");
});

test("v21 migration creates channel_invite and is repeatable", () => {
  const db = openDatabase({ path: ":memory:" });
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='channel_invite'",
  ).all();
  assert.equal(tables.length, 1);
  const indexes = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_channel_invite_channel'",
  ).all();
  assert.equal(indexes.length, 1);
  migrate(db);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 24);
  db.close();
});

test("reset-token rotates legacy invite links, keeps usage and is manager-only", async (t) => {
  const { app, base, channel, adminToken: token, memberToken, outsiderToken, outsider2Token } = await setup(t);
  const created = await call(base, `/api/channels/${channel.id}/invites`, {
    method: "POST", token, body: { note: "老链接", expiresInDays: 7 },
  });
  const inviteId = created.body.invite.id;
  const oldToken = new URL(created.body.url).pathname.split("/").pop();
  const acceptPath = (tok) => `/api/invites/${tok}/accept`;
  const first = await call(base, acceptPath(oldToken), { method: "POST", token: outsiderToken });
  assert.equal(first.body.joined, true);

  // 模拟 v23 之前的存量行：只有哈希、没有明文 token → 列表 url 为 null。
  app.db.prepare("UPDATE channel_invite SET token=NULL WHERE id=?").run(inviteId);
  const legacyList = await call(base, `/api/channels/${channel.id}/invites`, { token });
  assert.equal(legacyList.body.invites[0].url, null);

  const denied = await call(base, `/api/channels/${channel.id}/invites/${inviteId}/reset-token`, {
    method: "POST", token: memberToken,
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, "channel_owner_required");

  const reset = await call(base, `/api/channels/${channel.id}/invites/${inviteId}/reset-token`, {
    method: "POST", token,
  });
  assert.equal(reset.status, 200);
  const newToken = new URL(reset.body.url).pathname.split("/").pop();
  assert.notEqual(newToken, oldToken);
  assert.equal(reset.body.invite.note, "老链接");
  assert.equal(reset.body.invite.usedCount, 1, "reset must not reset usage");

  // 旧链接立即失效，新链接可继续加入且累计次数。
  const oldAfter = await call(base, acceptPath(oldToken), { method: "POST", token: outsider2Token });
  assert.equal(oldAfter.status, 404);
  assert.equal(oldAfter.body.code, "invite_not_found");
  const joined = await call(base, acceptPath(newToken), { method: "POST", token: outsider2Token });
  assert.equal(joined.status, 200);
  assert.equal(joined.body.joined, true);
  const row = app.db.prepare("SELECT used_count, token FROM channel_invite WHERE id=?").get(inviteId);
  assert.equal(row.used_count, 2);
  assert.equal(row.token, newToken);
  const relisted = await call(base, `/api/channels/${channel.id}/invites`, { token });
  assert.equal(relisted.body.invites[0].url, reset.body.url);
  assert.equal(countAudit(app.db, "channel_invite_token_reset"), 1);

  // 已撤销的邀请不可重置。
  const revoked = await call(base, `/api/channels/${channel.id}/invites/${inviteId}`, { method: "DELETE", token });
  assert.equal(revoked.status, 200);
  const resetRevoked = await call(base, `/api/channels/${channel.id}/invites/${inviteId}/reset-token`, {
    method: "POST", token,
  });
  assert.equal(resetRevoked.status, 400);
  assert.equal(resetRevoked.body.code, "invite_revoked");
});

test("invite preview is a public capability URL but accept still requires session", async (t) => {
  const { base, channel, adminToken: token } = await setup(t);
  const created = await call(base, `/api/channels/${channel.id}/invites`, {
    method: "POST", token, body: {},
  });
  assert.equal(created.status, 201);
  const plainToken = new URL(created.body.url).pathname.split("/").pop();

  // 链接卡片爬虫/未登录落地页：无会话也能读频道名与邀请人。
  const preview = await call(base, `/api/invites/${plainToken}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.channel.name, channel.name);
  assert.ok(preview.body.inviterName, "inviterName must be present for link card copy");

  // accept 不放行匿名：避免无会话占成员位。
  const accepted = await call(base, `/api/invites/${plainToken}/accept`, { method: "POST", body: {} });
  assert.equal(accepted.status, 401);
});
