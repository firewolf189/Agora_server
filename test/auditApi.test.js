import test from "node:test";
import assert from "node:assert/strict";
import { adminToken } from "./authHelper.js";
import { createSession, registerUser } from "../src/auth.js";
import { createApp } from "../src/index.js";

async function setup(t) {
  const app = createApp({ dbPath: ":memory:", activityBoardRefreshMs: 600_000, maxAgentHops: 8 });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const member = registerUser(app.db, {
    email: "audit-member@example.com", password: "password123", displayName: "审计成员",
  });
  const insert = app.db.prepare(
    `INSERT INTO admin_audit (id, actor, action, target, target_ref, reason, created_at)
     VALUES (?,?,?,?,?,?,?)`,
  );
  insert.run("audit-1", "admin-account", "channel_invite_created", "channel", "chan-a:invite-1", "拉新", "2026-12-08T01:00:00.000Z");
  insert.run("audit-2", "admin-account", "channel_member_removed", "channel", "chan-a", "违反群规, 第二次", "2026-12-08T02:00:00.000Z");
  insert.run("audit-3", "admin-account", "channel_invite_created", "channel", "chan-b:invite-2", "另一个频道", "2026-12-08T03:00:00.000Z");
  return {
    base,
    adminToken: adminToken(app),
    memberToken: createSession(app.db, member.accountId).token,
  };
}

async function get(base, path, token) {
  const response = await fetch(`${base}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: response.status, type: response.headers.get("content-type"), body };
}

test("audit read API lists invite/member actions for admins only", async (t) => {
  const { base, adminToken: token, memberToken } = await setup(t);

  const all = await get(base, "/api/admin/audit", token);
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.audits.map((row) => row.id), ["audit-3", "audit-2", "audit-1"]);
  assert.equal(all.body.audits[0].targetRef, "chan-b:invite-2");
  assert.equal(all.body.audits[0].createdAt, "2026-12-08T03:00:00.000Z");

  const byAction = await get(base, "/api/admin/audit?action=channel_invite_created", token);
  assert.equal(byAction.status, 200);
  assert.deepEqual(byAction.body.audits.map((row) => row.id), ["audit-3", "audit-1"]);

  const byChannel = await get(base, "/api/admin/audit?channelId=chan-a", token);
  assert.equal(byChannel.status, 200);
  assert.deepEqual(byChannel.body.audits.map((row) => row.id), ["audit-2", "audit-1"]);

  const limited = await get(base, "/api/admin/audit?limit=1", token);
  assert.equal(limited.status, 200);
  assert.equal(limited.body.audits.length, 1);
  assert.equal(limited.body.audits[0].id, "audit-3");

  const invalid = await get(base, "/api/admin/audit?limit=0", token);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_limit");

  const denied = await get(base, "/api/admin/audit", memberToken);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, "forbidden");

  const anonymous = await get(base, "/api/admin/audit");
  assert.equal(anonymous.status, 401);
});

test("audit export CSV is admin-only and keeps audit rows verbatim", async (t) => {
  const { base, adminToken: token, memberToken } = await setup(t);

  const csv = await get(base, "/api/admin/audit/export.csv", token);
  assert.equal(csv.status, 200);
  assert.match(csv.type, /text\/csv/);
  assert.match(csv.body, /^(?:\uFEFF)?id,createdAt,actor,action,target,targetRef,reason/);
  assert.match(csv.body, /audit-1,2026-12-08T01:00:00\.000Z,admin-account,channel_invite_created,channel,chan-a:invite-1,拉新/);
  assert.match(csv.body, /"违反群规, 第二次"/);

  const denied = await get(base, "/api/admin/audit/export.csv", memberToken);
  assert.equal(denied.status, 403);
});
