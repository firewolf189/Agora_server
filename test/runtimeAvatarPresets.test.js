// Runtime 品牌 svg 头像开放为 Agent / 群聊 / 人类 头像备选（白名单校验）。
import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/index.js";
import { adminToken } from "./authHelper.js";
import { RUNTIME_AVATAR_PRESETS } from "../src/avatars.js";
import { config } from "../src/config.js";

async function setup(t) {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  return { app, base: `http://127.0.0.1:${app.server.address().port}`, admin: adminToken(app) };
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

const PICKED = "/app/avatars/kimi.svg";

test("runtime svg whitelist covers the 11 shipped brand icons", () => {
  assert.equal(RUNTIME_AVATAR_PRESETS.length, 11);
  assert.ok(RUNTIME_AVATAR_PRESETS.includes(PICKED));
});

test("agent create and update accept a runtime svg avatar", async (t) => {
  const { app, base, admin } = await setup(t);
  const attached = await request(base, "/api/computer/attach", {
    method: "POST", body: { serverSlug: config.serverSlug, name: "avatar-lab" }, token: admin,
  });
  assert.equal(attached.status, 201);
  app.db.prepare("UPDATE computer SET runtimes_json=? WHERE id=?")
    .run(JSON.stringify(["pi"]), attached.body.machineId);

  const created = await request(base, "/api/agents", {
    method: "POST",
    body: { name: "rt-agent", description: "d", computerId: attached.body.machineId, runtime: "pi", model: "m", avatarUrl: PICKED },
    token: admin,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.agent.avatarUrl, PICKED);

  const updated = await request(base, `/api/agents/${created.body.agent.id}`, {
    method: "PATCH", body: { avatarUrl: "/app/avatars/claude.svg" }, token: admin,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));

  const rejected = await request(base, `/api/agents/${created.body.agent.id}`, {
    method: "PATCH", body: { avatarUrl: "/app/avatars/not-a-preset.svg" }, token: admin,
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, "invalid_avatar");
});

test("channel update accepts a runtime svg avatar", async (t) => {
  const { base, admin } = await setup(t);
  const created = await request(base, "/api/channels", {
    method: "POST", body: { name: "rt-channel", description: "d" }, token: admin,
  });
  assert.equal(created.status, 201);
  const updated = await request(base, `/api/channels/${created.body.channel.id}`, {
    method: "PATCH", body: { avatarUrl: PICKED }, token: admin,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
});

test("human avatar PATCH accepts a runtime svg avatar", async (t) => {
  const { base } = await setup(t);
  const token = await register(base, "rt@example.com");
  const patch = await request(base, "/api/auth/avatar", { method: "PATCH", body: { avatarUrl: PICKED }, token });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  assert.equal(patch.body.user.avatarUrl, PICKED);
});
