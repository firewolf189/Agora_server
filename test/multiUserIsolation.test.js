import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../src/index.js";
import { config } from "../src/config.js";
import { GENERAL_CHANNEL_ID, resolveTarget, scopedMember } from "../src/channels.js";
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

// 两个完全独立的租户：各自注册、attach 机器、创建同名 Agent。
async function setup(t) {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const admin = adminToken(app);

  async function tenant(email, displayName, machineName) {
    const registered = await request(base, "/api/auth/register", {
      method: "POST", body: { email, password: "password123", displayName, acceptedTerms: true },
    });
    assert.equal(registered.status, 201);
    const token = registered.body.token;
    const humanId = registered.body.user.id;
    const attached = await request(base, "/api/computer/attach", {
      method: "POST", body: { serverSlug: config.serverSlug, name: machineName }, token,
    });
    assert.equal(attached.status, 201);
    // 模拟 daemon preflight 上报运行时（真实流程中由机器自报）。
    app.db.prepare("UPDATE computer SET runtimes_json=? WHERE id=?")
      .run(JSON.stringify(["builtin", "codex", "pi"]), attached.body.machineId);
    const agent = await request(base, "/api/agents", {
      method: "POST",
      body: { name: "coder", description: "职责", computerId: attached.body.machineId, runtime: "codex", model: "m" },
      token,
    });
    assert.equal(agent.status, 201);
    const channels = await request(base, "/api/channels", { token });
    const all = channels.body.channels.find((channel) => channel.name === "ALL");
    return { token, humanId, machineId: attached.body.machineId, coderId: agent.body.agent.id, allId: all.id };
  }

  const alice = await tenant("alice@iso.test", "Alice", "alice-box");
  const bob = await tenant("bob@iso.test", "Bob", "bob-box");
  return { app, base, admin, alice, bob };
}

function sseStatus(base, path) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    const req = http.get(`${base}${path}`, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(res.statusCode);
        return;
      }
      res.once("data", () => { req.destroy(); finish(200); });
    });
    req.on("error", (error) => {
      if (settled) return;
      reject(error);
    });
  });
}

test("each user gets a private #ALL and agents live in per-creator namespaces", async (t) => {
  const { base, admin, alice, bob } = await setup(t);
  assert.notEqual(alice.allId, GENERAL_CHANNEL_ID);
  assert.notEqual(bob.allId, GENERAL_CHANNEL_ID);
  assert.notEqual(alice.allId, bob.allId);
  // 同名 Agent（甚至与 admin 种子 coder 同名）各自创建成功且 id 不同。
  assert.notEqual(alice.coderId, bob.coderId);

  const adminChannels = await request(base, "/api/channels", { token: admin });
  assert.ok(adminChannels.body.channels.some((channel) => channel.id === GENERAL_CHANNEL_ID));
  assert.ok(!adminChannels.body.channels.some((channel) => channel.id === alice.allId));

  for (const [tenant, other] of [[alice, bob], [bob, alice]]) {
    const channels = await request(base, "/api/channels", { token: tenant.token });
    assert.deepEqual(channels.body.channels.map((channel) => channel.id), [tenant.allId]);
    const members = await request(base, `/api/channels/${tenant.allId}/members`, { token: tenant.token });
    assert.deepEqual(members.body.agents.map((agent) => agent.id), [tenant.coderId]);
    const agents = await request(base, "/api/agents", { token: tenant.token });
    assert.deepEqual(agents.body.agents.map((agent) => agent.id), [tenant.coderId]);
    assert.ok(!agents.body.agents.some((agent) => agent.id === other.coderId));
  }
});

test("channels are invisible and unmanageable across users", async (t) => {
  const { base, alice, bob } = await setup(t);
  const created = await request(base, "/api/channels", {
    method: "POST", body: { name: "lab", agentIds: [alice.coderId] }, token: alice.token,
  });
  assert.equal(created.status, 201);
  const labId = created.body.channel.id;

  const bobChannels = await request(base, "/api/channels", { token: bob.token });
  assert.ok(!bobChannels.body.channels.some((channel) => channel.id === labId));
  // 同名频道在各自域内互不冲突。
  const bobLab = await request(base, "/api/channels", {
    method: "POST", body: { name: "lab" }, token: bob.token,
  });
  assert.equal(bobLab.status, 201);
  assert.notEqual(bobLab.body.channel.id, labId);

  for (const attempt of [
    { path: `/api/channels/${labId}/messages`, method: "GET" },
    { path: `/api/channels/${labId}/messages`, method: "POST", body: { content: "intrude" } },
    { path: `/api/channels/${labId}`, method: "PATCH", body: { name: "hacked" } },
    { path: `/api/channels/${labId}`, method: "DELETE" },
    { path: `/api/channels/${labId}/members`, method: "GET" },
  ]) {
    const result = await request(base, attempt.path, {
      method: attempt.method, body: attempt.body, token: bob.token,
    });
    assert.equal(result.status, 403, `${attempt.method} ${attempt.path} must be forbidden`);
    assert.equal(result.body.code, "channel_membership_required");
  }
});

test("agents and machines of another user are invisible and untouchable", async (t) => {
  const { app, base, alice, bob } = await setup(t);
  for (const attempt of [
    { path: `/api/agents/${alice.coderId}`, method: "GET" },
    { path: `/api/agents/${alice.coderId}`, method: "DELETE" },
    { path: `/api/agents/${alice.coderId}/dm`, method: "POST" },
    { path: `/api/computers/${alice.machineId}`, method: "GET" },
  ]) {
    const result = await request(base, attempt.path, { method: attempt.method, token: bob.token });
    assert.equal(result.status, 404, `${attempt.method} ${attempt.path} must be hidden`);
  }

  const bobComputers = await request(base, "/api/computers", { token: bob.token });
  assert.ok(!bobComputers.body.computers.some((computer) => computer.id === alice.machineId));
  const aliceComputers = await request(base, "/api/computers", { token: alice.token });
  assert.ok(aliceComputers.body.computers.some((computer) => computer.id === alice.machineId));

  // 抢占他人机器名被拒绝，机器归属不变。
  const hijack = await request(base, "/api/computer/attach", {
    method: "POST", body: { serverSlug: config.serverSlug, name: "alice-box" }, token: bob.token,
  });
  assert.equal(hijack.status, 403);
  assert.equal(hijack.body.code, "computer_owner_required");
  assert.equal(app.db.prepare("SELECT owner_id FROM computer WHERE id=?").get(alice.machineId).owner_id, alice.humanId);

  // DM 仅限本人 Agent：bob 无法与 alice 的 Agent 建 DM。
  const ownDm = await request(base, `/api/agents/${bob.coderId}/dm`, { method: "POST", token: bob.token });
  assert.equal(ownDm.status, 200);
});

test("mentions and name resolution never cross tenant boundaries", async (t) => {
  const { app, base, alice, bob } = await setup(t);
  const lab = await request(base, "/api/channels", {
    method: "POST", body: { name: "lab", agentIds: [alice.coderId] }, token: alice.token,
  });
  assert.equal(lab.status, 201);

  // 频道内 @ 只能指向本频道（即本人域内）的 Agent。
  const foreignMention = await request(base, `/api/channels/${lab.body.channel.id}/messages`, {
    method: "POST", body: { content: "hello", mentionIds: [bob.coderId] }, token: alice.token,
  });
  assert.equal(foreignMention.status, 400);
  assert.equal(foreignMention.body.code, "invalid_mentions");

  // 名字/目标解析全部落在 sender 的租户域内。
  const bobLab = await request(base, "/api/channels", {
    method: "POST", body: { name: "lab" }, token: bob.token,
  });
  assert.equal(resolveTarget(app.db, "#lab", { senderId: alice.humanId }).id, lab.body.channel.id);
  assert.equal(resolveTarget(app.db, "#lab", { senderId: bob.humanId }).id, bobLab.body.channel.id);
  assert.equal(resolveTarget(app.db, lab.body.channel.id, { senderId: bob.humanId }), null);
  assert.equal(resolveTarget(app.db, "@Bob", { senderId: alice.humanId }), null);
  assert.equal(resolveTarget(app.db, "@Alice", { senderId: bob.humanId }), null);
  assert.equal(scopedMember(app.db, "coder", alice.humanId).id, alice.coderId);
  assert.equal(scopedMember(app.db, "coder", bob.humanId).id, bob.coderId);
  assert.equal(scopedMember(app.db, "Bob", alice.humanId), null);
});

test("SSE requires a token and refuses cross-tenant channels", async (t) => {
  const { base, alice, bob } = await setup(t);
  const lab = await request(base, "/api/channels", {
    method: "POST", body: { name: "lab" }, token: alice.token,
  });
  assert.equal(lab.status, 201);

  assert.equal(await sseStatus(base, "/api/events"), 401);
  assert.equal(await sseStatus(base, `/api/events?token=${encodeURIComponent(alice.token)}`), 200);
  assert.equal(
    await sseStatus(base, `/api/events?channel=${lab.body.channel.id}&token=${encodeURIComponent(bob.token)}`),
    404,
  );
  assert.equal(
    await sseStatus(base, `/api/events?channel=${lab.body.channel.id}&token=${encodeURIComponent(alice.token)}`),
    200,
  );
});

test("device approval binds the token and machine to the approving user", async (t) => {
  const { app, base, alice, bob } = await setup(t);
  const grant = await request(base, "/api/auth/device/authorize", { method: "POST", body: {} });
  assert.equal(grant.status, 201);

  const pending = await request(base, "/api/auth/device/token", {
    method: "POST", body: { deviceCode: grant.body.deviceCode },
  });
  assert.equal(pending.status, 400);
  assert.equal(pending.body.code, "authorization_pending");

  // 批准需要登录；待批准列表对登录用户可见。
  const anonymousApprove = await request(base, "/api/auth/device/approve", {
    method: "POST", body: { userCode: grant.body.userCode },
  });
  assert.equal(anonymousApprove.status, 401);
  const requests = await request(base, "/api/auth/device/requests", { token: bob.token });
  assert.equal(requests.status, 200);
  assert.ok(requests.body.requests.some((entry) => entry.userCode === grant.body.userCode));

  const badCode = await request(base, "/api/auth/device/approve", {
    method: "POST", body: { userCode: "ABCD-0000" }, token: bob.token,
  });
  assert.equal(badCode.status, 404);
  const approved = await request(base, "/api/auth/device/approve", {
    method: "POST", body: { userCode: grant.body.userCode.toLowerCase() }, token: bob.token,
  });
  assert.equal(approved.status, 200);

  const token = await request(base, "/api/auth/device/token", {
    method: "POST", body: { deviceCode: grant.body.deviceCode },
  });
  assert.equal(token.status, 200);
  assert.equal(token.body.userId, bob.humanId);

  const me = await request(base, "/api/auth/me", { token: token.body.accessToken });
  assert.equal(me.status, 200);
  assert.equal(me.body.id, bob.humanId);

  const attached = await request(base, "/api/computer/attach", {
    method: "POST",
    body: { serverSlug: config.serverSlug, name: "bob-approved-box" },
    token: token.body.accessToken,
  });
  assert.equal(attached.status, 201);
  assert.equal(
    app.db.prepare("SELECT owner_id FROM computer WHERE id=?").get(attached.body.machineId).owner_id,
    bob.humanId,
  );
  const aliceComputers = await request(base, "/api/computers", { token: alice.token });
  assert.ok(!aliceComputers.body.computers.some((computer) => computer.id === attached.body.machineId));
});