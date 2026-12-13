// 人类用户头像自服务：/api/auth/session 输出 avatarUrl、PATCH /api/auth/avatar
// 白名单校验、清空回落 null。与 Agent 共用 AGENT_AVATAR_PRESETS + 已上传 URL。
import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/index.js";
import { adminToken } from "./authHelper.js";
import { AGENT_AVATAR_PRESETS, DEFAULT_AGENT_AVATAR_URL } from "../src/avatars.js";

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

async function register(base, email) {
  const result = await request(base, "/api/auth/register", {
    method: "POST",
    body: { email, password: "password123", displayName: email.split("@")[0], acceptedTerms: true },
  });
  assert.equal(result.status, 201);
  return result.body.token;
}

test("new session returns avatarUrl=null until the user picks one", async (t) => {
  const { base } = await setup(t);
  const token = await register(base, "h1@example.com");
  const session = await request(base, "/api/auth/session", { token });
  assert.equal(session.status, 200);
  assert.equal(session.body.user.avatarUrl, null);
});

test("PATCH /api/auth/avatar requires authentication", async (t) => {
  const { base } = await setup(t);
  const result = await request(base, "/api/auth/avatar", {
    method: "PATCH",
    body: { avatarUrl: DEFAULT_AGENT_AVATAR_URL },
  });
  assert.equal(result.status, 401);
});

test("PATCH rejects a missing avatarUrl field with invalid_avatar", async (t) => {
  const { base } = await setup(t);
  const token = await register(base, "h2@example.com");
  const result = await request(base, "/api/auth/avatar", { method: "PATCH", body: {}, token });
  assert.equal(result.status, 400);
  assert.equal(result.body.code, "invalid_avatar");
});

test("PATCH rejects a non-whitelist URL (external image, XSS-style payload)", async (t) => {
  const { base } = await setup(t);
  const token = await register(base, "h3@example.com");
  const bad = [
    "https://evil.example.com/x.png",
    "javascript:alert(1)",
    "/app/avatars/../../etc/passwd",
    "/app/avatars/random.png",
  ];
  for (const url of bad) {
    const result = await request(base, "/api/auth/avatar", { method: "PATCH", body: { avatarUrl: url }, token });
    assert.equal(result.status, 400, `expected 400 for ${url}`);
    assert.equal(result.body.code, "invalid_avatar");
  }
});

test("PATCH accepts any agent preset and persists it; subsequent GET reflects the change", async (t) => {
  const { base } = await setup(t);
  const token = await register(base, "h4@example.com");
  const picked = AGENT_AVATAR_PRESETS[2];
  const patch = await request(base, "/api/auth/avatar", { method: "PATCH", body: { avatarUrl: picked }, token });
  assert.equal(patch.status, 200);
  assert.equal(patch.body.user.avatarUrl, picked);
  const session = await request(base, "/api/auth/session", { token });
  assert.equal(session.body.user.avatarUrl, picked);
});

test("GET /api/auth/me reflects the avatar after PATCH (web AuthGate 走这个端点)", async (t) => {
  const { base } = await setup(t);
  const token = await register(base, "h4b@example.com");
  const picked = AGENT_AVATAR_PRESETS[3];
  const patch = await request(base, "/api/auth/avatar", { method: "PATCH", body: { avatarUrl: picked }, token });
  assert.equal(patch.status, 200);
  const me = await request(base, "/api/auth/me", { token });
  assert.equal(me.status, 200);
  assert.equal(me.body.avatarUrl, picked);
});

test("PATCH accepts an uploaded-avatar URL shaped as /api/avatars/<32hex>.png", async (t) => {
  const { base } = await setup(t);
  const token = await register(base, "h5@example.com");
  const uploaded = `/api/avatars/${"a".repeat(32)}.png`;
  const patch = await request(base, "/api/auth/avatar", { method: "PATCH", body: { avatarUrl: uploaded }, token });
  assert.equal(patch.status, 200);
  assert.equal(patch.body.user.avatarUrl, uploaded);
});

test("PATCH with empty string clears the avatar back to null (fallback to initial)", async (t) => {
  const { base } = await setup(t);
  const token = await register(base, "h6@example.com");
  const initial = await request(base, "/api/auth/avatar", {
    method: "PATCH", body: { avatarUrl: DEFAULT_AGENT_AVATAR_URL }, token,
  });
  assert.equal(initial.body.user.avatarUrl, DEFAULT_AGENT_AVATAR_URL);
  const cleared = await request(base, "/api/auth/avatar", {
    method: "PATCH", body: { avatarUrl: "" }, token,
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.user.avatarUrl, null);
});

test("PATCH only affects the caller's own row, not other members", async (t) => {
  const { base } = await setup(t);
  const alice = await register(base, "alice@example.com");
  const bob = await register(base, "bob@example.com");
  await request(base, "/api/auth/avatar", {
    method: "PATCH", body: { avatarUrl: AGENT_AVATAR_PRESETS[1] }, token: alice,
  });
  const bobSession = await request(base, "/api/auth/session", { token: bob });
  assert.equal(bobSession.body.user.avatarUrl, null);
});
