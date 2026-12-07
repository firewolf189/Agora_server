import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/index.js";
import { config } from "../src/config.js";
import { addChannelMember, ensureDm, getChannelById } from "../src/channels.js";
import { adminToken } from "./authHelper.js";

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

// 单租户 + 一个旁观人类（用于 owner 权限判定）。
async function setup(t) {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const admin = adminToken(app);

  async function register(email) {
    const registered = await request(base, "/api/auth/register", {
      method: "POST", body: { email, password: "password123", displayName: email.split("@")[0], acceptedTerms: true },
    });
    assert.equal(registered.status, 201);
    return { token: registered.body.token, humanId: registered.body.user.id };
  }

  const owner = await register("owner@example.com");
  const bystander = await register("bystander@example.com");
  const attached = await request(base, "/api/computer/attach", {
    method: "POST", body: { serverSlug: config.serverSlug, name: "delete-lab" }, token: owner.token,
  });
  assert.equal(attached.status, 201);
  app.db.prepare("UPDATE computer SET runtimes_json=? WHERE id=?")
    .run(JSON.stringify(["codex"]), attached.body.machineId);
  const agent = await request(base, "/api/agents", {
    method: "POST",
    body: { name: "coder", description: "职责", computerId: attached.body.machineId, runtime: "codex", model: "m" },
    token: owner.token,
  });
  assert.equal(agent.status, 201, JSON.stringify(agent.body));
  return { app, base, admin, owner, bystander, agentId: agent.body.agent.id };
}

async function createLab(base, token, name = "lab") {
  const created = await request(base, "/api/channels", {
    method: "POST", body: { name, description: "delete lab" }, token,
  });
  assert.equal(created.status, 201);
  return created.body.channel;
}

test("owner deletes a channel: archived, hidden from list, messages retained", async (t) => {
  const { app, base, owner } = await setup(t);
  const lab = await createLab(base, owner.token);
  const sent = await request(base, `/api/channels/${lab.id}/messages`, {
    method: "POST", body: { content: "hello" }, token: owner.token,
  });
  assert.equal(sent.status, 201);

  const deleted = await request(base, `/api/channels/${lab.id}`, { method: "DELETE", token: owner.token });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted, true);

  const listed = await request(base, "/api/channels", { token: owner.token });
  assert.ok(!listed.body.channels.some((channel) => channel.id === lab.id));
  // 软删除：消息行保留。
  const count = app.db.prepare("SELECT COUNT(*) AS count FROM message WHERE channel_id=?").get(lab.id).count;
  assert.equal(Number(count), 1);
  assert.ok(getChannelById(app.db, lab.id).archived_at);
  // 已归档频道再删 → 404。
  const again = await request(base, `/api/channels/${lab.id}`, { method: "DELETE", token: owner.token });
  assert.equal(again.status, 404);
});

test("deletable flag respects ownership and system channel", async (t) => {
  const { app, base, owner, bystander } = await setup(t);
  const lab = await createLab(base, owner.token);
  addChannelMember(app.db, lab.id, bystander.humanId);

  const ownerView = await request(base, "/api/channels", { token: owner.token });
  const ownerLab = ownerView.body.channels.find((channel) => channel.id === lab.id);
  assert.equal(ownerLab.deletable, true);
  const ownerAll = ownerView.body.channels.find((channel) => channel.system);
  assert.equal(ownerAll.deletable, false);

  const otherView = await request(base, "/api/channels", { token: bystander.token });
  const otherLab = otherView.body.channels.find((channel) => channel.id === lab.id);
  assert.equal(otherLab.deletable, false);

  const forbidden = await request(base, `/api/channels/${lab.id}`, { method: "DELETE", token: bystander.token });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, "channel_owner_required");

  const systemDelete = await request(base, `/api/channels/${ownerAll.id}`, { method: "DELETE", token: owner.token });
  assert.equal(systemDelete.status, 400);
  assert.equal(systemDelete.body.code, "system_channel_read_only");
});

test("dm delete archives and ensureDm revives the same row with history", async (t) => {
  const { app, base, owner, agentId } = await setup(t);
  const opened = await request(base, `/api/agents/${agentId}/dm`, { method: "POST", token: owner.token });
  assert.equal(opened.status, 200);
  const dm = opened.body.channel;
  assert.equal(dm.kind, "dm");
  assert.equal(dm.deletable, true);
  const sent = await request(base, `/api/channels/${dm.id}/messages`, {
    method: "POST", body: { content: "hi agent" }, token: owner.token,
  });
  assert.equal(sent.status, 201);

  const deleted = await request(base, `/api/channels/${dm.id}`, { method: "DELETE", token: owner.token });
  assert.equal(deleted.status, 200);
  const listed = await request(base, "/api/channels", { token: owner.token });
  assert.ok(!listed.body.channels.some((channel) => channel.id === dm.id));

  // 再次发起私聊：复活同一行，历史消息保留。
  const reopened = await request(base, `/api/agents/${agentId}/dm`, { method: "POST", token: owner.token });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.channel.id, dm.id);
  assert.equal(reopened.body.channel.messageCount, 1);
  assert.equal(getChannelById(app.db, dm.id).archived_at, null);

  // ensureDm 直接调用同样复活（agent 侧发起路径）。
  app.db.prepare("UPDATE channel SET archived_at=? WHERE id=?").run(new Date().toISOString(), dm.id);
  const revived = ensureDm(app.db, owner.humanId, agentId);
  assert.equal(revived.id, dm.id);
  assert.equal(revived.archived_at, null);
});

test("dm still rejects PATCH and threads reject DELETE", async (t) => {
  const { base, owner, agentId } = await setup(t);
  const opened = await request(base, `/api/agents/${agentId}/dm`, { method: "POST", token: owner.token });
  const dm = opened.body.channel;
  const patched = await request(base, `/api/channels/${dm.id}`, {
    method: "PATCH", body: { description: "nope" }, token: owner.token,
  });
  assert.equal(patched.status, 400);
  assert.equal(patched.body.code, "invalid_channel_kind");

  const general = (await request(base, "/api/channels", { token: owner.token }))
    .body.channels.find((channel) => channel.system);
  const sent = await request(base, `/api/channels/${general.id}/messages`, {
    method: "POST", body: { content: "root" }, token: owner.token,
  });
  const thread = await request(base, `/api/messages/${sent.body.message.id}/thread`, { method: "POST", token: owner.token });
  assert.equal(thread.status, 200);
  const deleted = await request(base, `/api/channels/${thread.body.thread.id}`, { method: "DELETE", token: owner.token });
  assert.equal(deleted.status, 400);
  assert.equal(deleted.body.code, "invalid_channel_kind");
});

test("channel delete requires a session", async (t) => {
  const { base, owner } = await setup(t);
  const lab = await createLab(base, owner.token);
  const anonymous = await request(base, `/api/channels/${lab.id}`, { method: "DELETE" });
  assert.equal(anonymous.status, 401);
});