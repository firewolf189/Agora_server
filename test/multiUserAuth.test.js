// Multi-user auth: register/login/logout, account disabling, admin management.
import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/index.js";
import { GENERAL_CHANNEL_ID } from "../src/channels.js";
import { adminToken } from "./authHelper.js";

async function setup(t) {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  return {
    app,
    admin: adminToken(app),
    base: `http://127.0.0.1:${app.server.address().port}`,
  };
}

async function request(base, path, { method = "GET", body, token = null } = {}) {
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

function register(base, email, extra = {}) {
  return request(base, "/api/auth/register", {
    method: "POST",
    body: { email, password: "password123", displayName: email.split("@")[0], acceptedTerms: true, ...extra },
  });
}

test("registration creates a member account with its own #ALL world", async (t) => {
  const { base } = await setup(t);
  const result = await register(base, "alice@example.com", { displayName: "Alice" });
  assert.equal(result.status, 201);
  assert.equal(typeof result.body.token, "string");
  assert.equal(result.body.user.role, "member");
  assert.equal(result.body.user.email, "alice@example.com");
  assert.equal(result.body.user.displayName, "Alice");

  const session = await request(base, "/api/auth/session", { token: result.body.token });
  assert.equal(session.status, 200);
  assert.equal(session.body.user.id, result.body.user.id);

  // 新用户的世界只有一个专属 #ALL，且不是 admin 的固定 #ALL。
  const channels = await request(base, "/api/channels", { token: result.body.token });
  assert.equal(channels.status, 200);
  assert.equal(channels.body.channels.length, 1);
  assert.equal(channels.body.channels[0].name, "ALL");
  assert.notEqual(channels.body.channels[0].id, GENERAL_CHANNEL_ID);

  const unauthenticated = await request(base, "/api/channels");
  assert.equal(unauthenticated.status, 401);
});

test("registration validates email format, password strength, and duplicates", async (t) => {
  const { base } = await setup(t);
  const invalid = await register(base, "not-an-email");
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_email");

  const weak = await request(base, "/api/auth/register", {
    method: "POST", body: { email: "weak@example.com", password: "short", acceptedTerms: true },
  });
  assert.equal(weak.status, 400);
  assert.equal(weak.body.code, "weak_password");

  const first = await register(base, "dup@example.com");
  assert.equal(first.status, 201);
  const duplicate = await register(base, "DUP@example.com");
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, "email_taken");
});

test("registration requires explicit terms acceptance", async (t) => {
  const { base } = await setup(t);
  const missing = await request(base, "/api/auth/register", {
    method: "POST", body: { email: "no-terms@example.com", password: "password123" },
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "terms_required");

  const refused = await request(base, "/api/auth/register", {
    method: "POST", body: { email: "no-terms@example.com", password: "password123", acceptedTerms: false },
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, "terms_required");

  const accepted = await register(base, "no-terms@example.com");
  assert.equal(accepted.status, 201);
});

test("login issues a session, wrong passwords fail, logout revokes the token", async (t) => {
  const { base } = await setup(t);
  const registered = await register(base, "login@example.com");
  assert.equal(registered.status, 201);

  const wrong = await request(base, "/api/auth/login", {
    method: "POST", body: { username: "login@example.com", password: "wrong-password" },
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.code, "invalid_credentials");

  const loggedIn = await request(base, "/api/auth/login", {
    method: "POST", body: { username: "LOGIN@example.com", password: "password123" },
  });
  assert.equal(loggedIn.status, 200);
  assert.equal(loggedIn.body.user.id, registered.body.user.id);

  const out = await request(base, "/api/auth/logout", { method: "POST", token: loggedIn.body.token });
  assert.equal(out.status, 200);
  const revoked = await request(base, "/api/auth/session", { token: loggedIn.body.token });
  assert.equal(revoked.status, 401);
});

test("disabling an account kills its sessions and blocks login", async (t) => {
  const { app, base, admin } = await setup(t);
  const registered = await register(base, "ban@example.com");
  assert.equal(registered.status, 201);
  const accountId = registered.body.user.accountId;

  const patched = await request(base, `/api/admin/users/${accountId}`, {
    method: "PATCH", body: { disabled: true }, token: admin,
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.user.disabled, true);

  const revoked = await request(base, "/api/auth/session", { token: registered.body.token });
  assert.equal(revoked.status, 401);
  const blocked = await request(base, "/api/auth/login", {
    method: "POST", body: { username: "ban@example.com", password: "password123" },
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, "account_disabled");

  const restored = await request(base, `/api/admin/users/${accountId}`, {
    method: "PATCH", body: { disabled: false }, token: admin,
  });
  assert.equal(restored.status, 200);
  const back = await request(base, "/api/auth/login", {
    method: "POST", body: { username: "ban@example.com", password: "password123" },
  });
  assert.equal(back.status, 200);
  assert.ok(app.db.prepare("SELECT 1 FROM account WHERE id=?").get(accountId));
});

test("admin user management is admin-only and protects the last admin", async (t) => {
  const { app, base, admin } = await setup(t);
  const registered = await register(base, "managed@example.com");
  assert.equal(registered.status, 201);

  const forbidden = await request(base, "/api/admin/users", { token: registered.body.token });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, "admin_required");

  const listed = await request(base, "/api/admin/users", { token: admin });
  assert.equal(listed.status, 200);
  const usernames = listed.body.users.map((user) => user.username);
  assert.ok(usernames.includes(app.seedAdmin.username));
  assert.ok(usernames.includes("managed@example.com"));

  const created = await request(base, "/api/admin/users", {
    method: "POST",
    body: { email: "second-admin@example.com", password: "password123", role: "admin" },
    token: admin,
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.user.role, "admin");

  // 重置密码后旧会话失效，新密码可登录。
  const reset = await request(base, `/api/admin/users/${registered.body.user.accountId}`, {
    method: "PATCH", body: { password: "reset-password-9" }, token: admin,
  });
  assert.equal(reset.status, 200);
  const oldSession = await request(base, "/api/auth/session", { token: registered.body.token });
  assert.equal(oldSession.status, 401);
  const relogin = await request(base, "/api/auth/login", {
    method: "POST", body: { username: "managed@example.com", password: "reset-password-9" },
  });
  assert.equal(relogin.status, 200);

  // 最后一个 admin 不可降级：先降级第二个 admin，再试种子 admin。
  const demoteSecond = await request(base, `/api/admin/users/${created.body.user.id}`, {
    method: "PATCH", body: { role: "member" }, token: admin,
  });
  assert.equal(demoteSecond.status, 200);
  const adminAccount = listed.body.users.find((user) => user.username === app.seedAdmin.username);
  const demote = await request(base, `/api/admin/users/${adminAccount.id}`, {
    method: "PATCH", body: { role: "member" }, token: admin,
  });
  assert.equal(demote.status, 400);
  assert.equal(demote.body.code, "last_admin");
});

test("changing the password keeps the current session and revokes the others", async (t) => {
  const { base } = await setup(t);
  const registered = await register(base, "rotate@example.com");
  assert.equal(registered.status, 201);
  const other = await request(base, "/api/auth/login", {
    method: "POST", body: { username: "rotate@example.com", password: "password123" },
  });
  assert.equal(other.status, 200);

  const wrongCurrent = await request(base, "/api/auth/password", {
    method: "POST", body: { currentPassword: "nope", newPassword: "new-password-1" },
    token: registered.body.token,
  });
  assert.equal(wrongCurrent.status, 401);

  const weakNew = await request(base, "/api/auth/password", {
    method: "POST", body: { currentPassword: "password123", newPassword: "short" },
    token: registered.body.token,
  });
  assert.equal(weakNew.status, 400);
  assert.equal(weakNew.body.code, "weak_password");

  const changed = await request(base, "/api/auth/password", {
    method: "POST", body: { currentPassword: "password123", newPassword: "new-password-1" },
    token: registered.body.token,
  });
  assert.equal(changed.status, 200);
  const kept = await request(base, "/api/auth/session", { token: registered.body.token });
  assert.equal(kept.status, 200);
  const revoked = await request(base, "/api/auth/session", { token: other.body.token });
  assert.equal(revoked.status, 401);
});

// 限速桶按 IP+分钟共享，放在文件最后避免影响其他用例。
test("register and login are rate limited per IP", async (t) => {
  const { base } = await setup(t);
  const statuses = [];
  for (let i = 0; i < 35; i += 1) {
    const result = await request(base, "/api/auth/login", {
      method: "POST", body: { username: `flood${i}@example.com`, password: "password123" },
    });
    statuses.push(result.status);
  }
  assert.ok(statuses.includes(429), "expected a 429 once the per-minute budget is exhausted");
  assert.notEqual(statuses[0], 429);
});