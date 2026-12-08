import test from "node:test";
import assert from "node:assert/strict";
import { createSession, registerUser } from "../src/auth.js";
import { createChannel } from "../src/channels.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";

// 回归：被移出频道的人类应能凭有效邀请链接重新加入（同链接或新链接）。
async function setup(t) {
  const app = createApp({ dbPath: ":memory:", activityBoardRefreshMs: 600_000, maxAgentHops: 8 });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const owner = registerUser(app.db, { email: "owner@example.com", password: "password123", displayName: "群主" });
  const invitee = registerUser(app.db, { email: "invitee@example.com", password: "password123", displayName: "被移者" });
  const channel = createChannel(app.db, {
    kind: "public", name: "共享群", ownerId: owner.humanId, memberIds: [owner.humanId],
  });
  return {
    app, base, channel, owner, invitee,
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

async function createInvite(base, channel, token, body = {}) {
  const created = await call(base, `/api/channels/${channel.id}/invites`, {
    method: "POST", body: { expiresInDays: 7, ...body }, token,
  });
  assert.equal(created.status, 201);
  return created.body;
}

function inviteToken(url) {
  return url.split("?")[0].split("/").pop();
}

test("removed human can rejoin with the same multi-use invite and with a fresh invite", async (t) => {
  const { base, channel, owner, invitee, ownerToken, inviteeToken } = await setup(t);
  const invite = await createInvite(base, channel, ownerToken);
  const token = inviteToken(invite.url);
  const first = await call(base, `/api/invites/${encodeURIComponent(token)}/accept`, { method: "POST", token: inviteeToken });
  assert.equal(first.status, 200);
  assert.equal(first.body.joined, true);

  // 群主移除（需 reason）。
  const removed = await call(base, `/api/channels/${channel.id}/members/${invitee.accountId}`, {
    method: "DELETE", body: { reason: "test removal" }, token: ownerToken,
  });
  assert.equal(removed.status, 200);

  // 同一条多次链接重新加入。
  const preview = await call(base, `/api/invites/${encodeURIComponent(token)}`, { token: inviteeToken });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.alreadyMember, false);
  const rejoin = await call(base, `/api/invites/${encodeURIComponent(token)}/accept`, { method: "POST", token: inviteeToken });
  assert.equal(rejoin.status, 200, JSON.stringify(rejoin.body));
  assert.equal(rejoin.body.joined, true);
  const members = await call(base, `/api/channels/${channel.id}/members`, { token: inviteeToken });
  assert.ok(members.body.humans.some((human) => human.id === invitee.humanId));

  // 再移除，用新链接加入。
  await call(base, `/api/channels/${channel.id}/members/${invitee.accountId}`, {
    method: "DELETE", body: { reason: "test removal 2" }, token: ownerToken,
  });
  const fresh = await createInvite(base, channel, ownerToken);
  const freshToken = inviteToken(fresh.url);
  const rejoin2 = await call(base, `/api/invites/${encodeURIComponent(freshToken)}/accept`, { method: "POST", token: inviteeToken });
  assert.equal(rejoin2.status, 200, JSON.stringify(rejoin2.body));
  assert.equal(rejoin2.body.joined, true);
});

// 回归（B 机真实故障）：群主恰为 admin（config.humanId）时，免会话的 preview
// 不得把 alreadyMember 回退判定到 admin 身上——否则加入页恒显示「你已是成员」，
// 被移出的人类永远点不到「加入频道」。
test("preview alreadyMember follows the caller session, not the admin fallback", async (t) => {
  const { app, base, invitee, inviteeToken } = await setup(t);
  const adminAccount = app.db.prepare("SELECT id FROM account WHERE role='admin' ORDER BY created_at LIMIT 1").get();
  const adminToken = createSession(app.db, adminAccount.id).token;
  const channel = createChannel(app.db, {
    kind: "public", name: "admin 的群", ownerId: config.humanId, memberIds: [config.humanId],
  });
  const invite = await createInvite(base, channel, adminToken);
  const token = inviteToken(invite.url);

  // 未入群的登录用户：alreadyMember 必须为 false（修复前恒 true）。
  const before = await call(base, `/api/invites/${encodeURIComponent(token)}`, { token: inviteeToken });
  assert.equal(before.status, 200);
  assert.equal(before.body.alreadyMember, false);
  // 匿名（链接卡片爬虫/未登录落地页）同样视为非成员。
  const anon = await call(base, `/api/invites/${encodeURIComponent(token)}`);
  assert.equal(anon.status, 200);
  assert.equal(anon.body.alreadyMember, false);

  // 加入后 preview 应识别出成员身份。
  const joined = await call(base, `/api/invites/${encodeURIComponent(token)}/accept`, { method: "POST", token: inviteeToken });
  assert.equal(joined.body.joined, true);
  const asMember = await call(base, `/api/invites/${encodeURIComponent(token)}`, { token: inviteeToken });
  assert.equal(asMember.body.alreadyMember, true);

  // 移除后 preview 回到 false，同链接可重入。
  const removed = await call(base, `/api/channels/${channel.id}/members/${invitee.accountId}`, {
    method: "DELETE", body: { reason: "test removal" }, token: adminToken,
  });
  assert.equal(removed.status, 200);
  const afterRemove = await call(base, `/api/invites/${encodeURIComponent(token)}`, { token: inviteeToken });
  assert.equal(afterRemove.body.alreadyMember, false);
  const rejoin = await call(base, `/api/invites/${encodeURIComponent(token)}/accept`, { method: "POST", token: inviteeToken });
  assert.equal(rejoin.status, 200, JSON.stringify(rejoin.body));
  assert.equal(rejoin.body.joined, true);
});