// 账号安全兜底（P0-6）：人工重置 API + 受控脚本 + admin_audit 审计。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/index.js";
import { adminToken } from "./authHelper.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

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

function register(base, email) {
  return request(base, "/api/auth/register", {
    method: "POST",
    body: { email, password: "password123", displayName: email.split("@")[0], acceptedTerms: true },
  });
}

test("admin reset returns a one-time password, revokes sessions, and writes audit", async (t) => {
  const { app, base, admin } = await setup(t);
  const registered = await register(base, "victim@example.com");
  assert.equal(registered.status, 201);
  const accountId = registered.body.user.accountId;

  const reset = await request(base, `/api/admin/accounts/${accountId}/reset-password`, {
    method: "POST", body: { reason: "工单 12345" }, token: admin,
  });
  assert.equal(reset.status, 200);
  assert.ok(typeof reset.body.temporaryPassword === "string" && reset.body.temporaryPassword.length === 16);

  const audit = app.db.prepare("SELECT * FROM admin_audit WHERE target=?").get(accountId);
  assert.equal(audit.action, "password_reset");
  assert.equal(audit.actor, "admin");
  assert.equal(audit.reason, "工单 12345");
  assert.equal(audit.target_ref, "victim@example.com");
  assert.ok(audit.created_at);

  const revoked = await request(base, "/api/auth/session", { token: registered.body.token });
  assert.equal(revoked.status, 401);
  const oldLogin = await request(base, "/api/auth/login", {
    method: "POST", body: { username: "victim@example.com", password: "password123" },
  });
  assert.equal(oldLogin.status, 401);
  const newLogin = await request(base, "/api/auth/login", {
    method: "POST", body: { username: "victim@example.com", password: reset.body.temporaryPassword },
  });
  assert.equal(newLogin.status, 200);
});

test("reset API enforces admin role, reason and protected accounts", async (t) => {
  const { app, base, admin } = await setup(t);
  const registered = await register(base, "member2@example.com");
  const accountId = registered.body.user.accountId;

  const asMember = await request(base, `/api/admin/accounts/${accountId}/reset-password`, {
    method: "POST", body: { reason: "x" }, token: registered.body.token,
  });
  assert.equal(asMember.status, 403);

  const noReason = await request(base, `/api/admin/accounts/${accountId}/reset-password`, {
    method: "POST", body: {}, token: admin,
  });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "reason_required");

  const adminAccount = app.db.prepare("SELECT id FROM account WHERE role='admin'").get();
  const protectedReset = await request(base, `/api/admin/accounts/${adminAccount.id}/reset-password`, {
    method: "POST", body: { reason: "x" }, token: admin,
  });
  assert.equal(protectedReset.status, 400);
  assert.equal(protectedReset.body.code, "protected_account");

  const missing = await request(base, "/api/admin/accounts/nope/reset-password", {
    method: "POST", body: { reason: "x" }, token: admin,
  });
  assert.equal(missing.status, 404);
});

test("reset-password script works against the configured database file", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-reset-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "agora.sqlite");
  const app = createApp({ dbPath });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const registered = await register(base, "script@example.com");
  assert.equal(registered.status, 201);
  await app.close();

  const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, "scripts/reset-password.mjs"), ...args], {
    env: { ...process.env, DB_PATH: dbPath, DATA_DIR: dir },
    encoding: "utf8",
  });

  const missingReason = run("--email", "script@example.com", "--operator", "ops");
  assert.notEqual(missingReason.status, 0);
  assert.match(missingReason.stderr, /--reason/);

  const ok = run("--email", "script@example.com", "--reason", "工单 999", "--operator", "ops");
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /临时密码/);

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  const audit = db.prepare("SELECT * FROM admin_audit WHERE target_ref='script@example.com'").get();
  assert.equal(audit.action, "password_reset");
  assert.equal(audit.actor, "ops");
  assert.equal(audit.reason, "工单 999");
  const sessions = db.prepare("SELECT COUNT(*) AS n FROM session").get();
  assert.equal(Number(sessions.n), 0);
  db.close();
});
