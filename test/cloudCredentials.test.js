// per-agent 云凭证（Devix/FAM）测试：v13 迁移、CRUD/脱敏/env 回退、
// API POST/PATCH/probe 语义、虚拟机器与 env 解耦、无凭证启动失败、
// 双 agent 凭证隔离、Devix 换凭证作废 session。
// 设计见 DOC/云端Agent凭证per-agent配置设计.md。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

// 本文件假设"无 env 凭证"部署：先清掉 shell 残留的 FAM_*/CLOUD_AGENT_*，
// 再动态加载模块（config 在导入时快照 env，静态 import 会被提前求值）。
for (const key of Object.keys(process.env)) {
  if (key.startsWith("FAM_") || key.startsWith("CLOUD_AGENT_")) delete process.env[key];
}
const { addChannelMember, ensureGeneral } = await import("../src/channels.js");
const {
  cloudCredentialView,
  deleteCloudCredential,
  getCloudCredential,
  normalizeCredentialInput,
  resolveDevixConfig,
  resolveFamConfig,
  saveCloudCredential,
} = await import("../src/cloudCredentials.js");
const { config } = await import("../src/config.js");
const { openDatabase } = await import("../src/db.js");
const { createCloudAgentRunner } = await import("../src/cloudAgentRunner.js");
const { createFamRunner } = await import("../src/famAgent.js");
const { createApp } = await import("../src/index.js");
const { uuid } = await import("../src/ids.js");
const { appendMessage } = await import("../src/messages.js");
const { getMemberByName, seedMembers, upsertMember } = await import("../src/members.js");
const { adminToken, withAdminAuth } = await import("./authHelper.js");

let authToken = null;

function fakeJwt(credentialId) {
  return `h.${Buffer.from(JSON.stringify({ credential_id: credentialId })).toString("base64url")}.s`;
}

async function until(predicate, label = "condition", timeoutMs = 4000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await delay(10);
  }
}

async function setupApp(t) {
  const app = createApp({ dbPath: ":memory:", publicUrl: "http://127.0.0.1:8787" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  authToken = adminToken(app);
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

async function request(base, path, { method = "GET", body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: withAdminAuth(authToken, body !== undefined ? { "Content-Type": "application/json" } : {}),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

// mock FAM：只认指定 JWT；card 200，其余 401（复刻 "Active credential required"）。
function startMockFam(t, expectedJwt) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || "";
    hits.push({ url: req.url, auth, userId: req.headers["x-fam-user-id"] || "" });
    if (auth !== `Bearer ${expectedJwt}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "Active credential required" }));
      return;
    }
    if (req.url.includes("/.well-known/agent-card.json")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: "cc_test", capabilities: { streaming: true } }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end("{}");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      t.after(() => server.close());
      resolve({ url: `http://127.0.0.1:${server.address().port}`, hits });
    });
  });
}

function startMockDevix(t, expectedToken) {
  const server = http.createServer((req, res) => {
    if ((req.headers.authorization || "") !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "unauthorized" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify([]));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      t.after(() => server.close());
      resolve({ url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function seededDb(t) {
  const db = openDatabase({ path: ":memory:" });
  t.after(() => db.close());
  seedMembers(db);
  return db;
}

function makeAgent(db, name, computerId, extra = {}) {
  const general = ensureGeneral(db);
  const agent = upsertMember(db, {
    kind: "agent",
    name,
    credentialKey: `sk_agent_${randomBytes(28).toString("hex")}`,
    computerId,
    ...extra,
  });
  addChannelMember(db, general.id, agent.id);
  return { general, agent };
}

// ---- 迁移 / CRUD / 解析 / 脱敏 ----

test("v15 migration creates agent_cloud_credential, fingerprint and use_sandbox columns", (t) => {
  const db = seededDb(t);
  assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 23);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_cloud_credential'").all();
  assert.equal(tables.length, 1);
  const columns = db.prepare("PRAGMA table_info(cloud_agent_state)").all().map((column) => column.name);
  assert.equal(columns.includes("credential_fingerprint"), true);
  const credColumns = db.prepare("PRAGMA table_info(agent_cloud_credential)").all().map((column) => column.name);
  assert.equal(credColumns.includes("use_sandbox"), true);
});

test("credential CRUD, per-field env fallback and masked view", (t) => {
  const db = seededDb(t);
  const { agent } = makeAgent(db, "famview", config.famComputerId, { runtime: "fam", model: "cc_test" });
  const jwt = fakeJwt(41);
  saveCloudCredential(db, agent.id, "fam", { baseUrl: "https://fin-agent-management.taobao.net", secret: jwt, userId: "69929" });
  const resolved = resolveFamConfig(db, agent);
  assert.equal(resolved.complete, true);
  assert.equal(resolved.jwt, jwt);
  assert.equal(resolved.userId, "69929");
  const view = cloudCredentialView(db, agent);
  assert.equal(view.configured, true);
  assert.equal(view.source, "agent");
  assert.equal(view.credentialId, "41");
  assert.equal(view.env, "daily");
  assert.equal(view.secretTail, jwt.slice(-4));
  assert.equal(JSON.stringify(view).includes(jwt), false);
  // 部分字段行：baseUrl 留空回退 defaults。
  saveCloudCredential(db, agent.id, "fam", { baseUrl: null, secret: jwt, userId: null });
  const merged = resolveFamConfig(db, agent, { baseUrl: "https://fallback.example.com", jwt: "", userId: "1001" });
  assert.equal(merged.baseUrl, "https://fallback.example.com");
  assert.equal(merged.jwt, jwt);
  assert.equal(merged.userId, "1001");
  // 删除 → 完全回退 defaults。
  deleteCloudCredential(db, agent.id);
  assert.equal(getCloudCredential(db, agent.id), null);
  const fallback = resolveFamConfig(db, agent, { baseUrl: "https://fallback.example.com", jwt: fakeJwt(7), userId: "1001" });
  assert.equal(fallback.hasRow, false);
  assert.equal(fallback.complete, true);
  assert.equal(cloudCredentialView(db, agent).source, "none");
  // 跨 runtime 行不被误用。
  saveCloudCredential(db, agent.id, "cloudagent", { baseUrl: "https://devix.example.com", secret: "tok", userId: null });
  assert.equal(resolveFamConfig(db, agent, { baseUrl: "", jwt: "", userId: "" }).hasRow, false);
});

test("normalizeCredentialInput validates creation and merges on patch", () => {
  assert.throws(() => normalizeCredentialInput("fam", { secret: "" }, { creating: true }), /cloud_credential_required|FAM JWT/);
  assert.throws(() => normalizeCredentialInput("cloudagent", { secret: "tok" }, { creating: true }), /baseUrl/);
  assert.throws(() => normalizeCredentialInput("fam", { baseUrl: "ftp://x", secret: "s" }, { creating: true }), /HTTP URL/);
  const created = normalizeCredentialInput("fam", { secret: " jwt-x ", userId: " 69929 " }, { creating: true });
  assert.deepEqual(created, { baseUrl: null, secret: "jwt-x", userId: "69929", useSandbox: false });
  const existing = { base_url: "https://a.example.com", secret: "old", user_id: "1" };
  const merged = normalizeCredentialInput("fam", { secret: "", userId: "2" }, { existing, creating: false });
  assert.deepEqual(merged, { baseUrl: "https://a.example.com", secret: "old", userId: "2", useSandbox: false });
});

test("fam useSandbox toggle persists, merges and surfaces in view", (t) => {
  const db = seededDb(t);
  const { agent } = makeAgent(db, "famsandbox", config.famComputerId, { runtime: "fam", model: "cc_test" });
  const jwt = fakeJwt(41);
  const created = normalizeCredentialInput("fam", { env: "daily", secret: jwt, userId: "69929", useSandbox: true }, { creating: true });
  assert.equal(created.useSandbox, true);
  saveCloudCredential(db, agent.id, "fam", created);
  assert.equal(resolveFamConfig(db, agent).useSandbox, true);
  assert.equal(cloudCredentialView(db, agent).useSandbox, true);
  // PATCH 未传开关 → 保留旧值；显式 false → 关回纯对话。
  const row = getCloudCredential(db, agent.id);
  assert.equal(normalizeCredentialInput("fam", { secret: "" }, { existing: row, creating: false }).useSandbox, true);
  const off = normalizeCredentialInput("fam", { useSandbox: false }, { existing: row, creating: false });
  assert.equal(off.useSandbox, false);
  saveCloudCredential(db, agent.id, "fam", off);
  assert.equal(resolveFamConfig(db, agent).useSandbox, false);
  assert.equal(cloudCredentialView(db, agent).useSandbox, false);
  // 非布尔拒绝；cloudagent 强制关。
  assert.throws(() => normalizeCredentialInput("fam", { secret: "s", useSandbox: "yes" }, { creating: true }), /useSandbox/);
  const devix = normalizeCredentialInput("cloudagent", { baseUrl: "https://d.example.com", secret: "tok", useSandbox: true }, { creating: true });
  assert.equal(devix.useSandbox, false);
});

test("fam env choice maps to hardcoded platform URLs; explicit baseUrl wins", () => {
  const daily = normalizeCredentialInput("fam", { env: "daily", secret: "s", userId: "1" }, { creating: true });
  assert.equal(daily.baseUrl, "https://fin-agent-management.taobao.net");
  const prod = normalizeCredentialInput("fam", { env: "prod", secret: "s", userId: "1" }, { creating: true });
  assert.equal(prod.baseUrl, "https://fin-agent-management.alibaba-inc.com");
  // 显式 baseUrl 优先于 env（API 兼容）。
  const explicit = normalizeCredentialInput("fam", { env: "prod", baseUrl: "https://custom.example.com", secret: "s" }, { creating: true });
  assert.equal(explicit.baseUrl, "https://custom.example.com");
  assert.throws(() => normalizeCredentialInput("fam", { env: "staging", secret: "s" }, { creating: true }), /daily or prod/);
  // PATCH：只换环境，secret 留空保留旧值。
  const existing = { base_url: "https://fin-agent-management.taobao.net", secret: "old", user_id: "1" };
  const switched = normalizeCredentialInput("fam", { env: "prod", secret: "" }, { existing, creating: false });
  assert.equal(switched.baseUrl, "https://fin-agent-management.alibaba-inc.com");
  assert.equal(switched.secret, "old");
});

test("fam baseUrl falls back to built-in daily URL without env", (t) => {
  const db = seededDb(t);
  const { agent } = makeAgent(db, "famdefault", config.famComputerId, { runtime: "fam", model: "cc_test" });
  const resolved = resolveFamConfig(db, agent, { baseUrl: "", jwt: "", userId: "" });
  assert.equal(resolved.baseUrl, "https://fin-agent-management.taobao.net");
  // 地址内置不代表凭证齐备：JWT/工号仍缺一不可。
  assert.equal(resolved.complete, false);
});

// ---- API：虚拟机器解耦 / 无凭证启动失败 ----

test("virtual cloud machines exist without env; credential-less fam start fails with reason", async (t) => {
  const { app, base } = await setupApp(t);
  const listed = await request(base, "/api/computers");
  const fam = listed.body.computers.find((computer) => computer.id === config.famComputerId);
  const devix = listed.body.computers.find((computer) => computer.id === config.cloudComputerId);
  assert.ok(fam && devix);
  assert.equal(fam.online, true);
  assert.equal(devix.online, true);
  const created = await request(base, "/api/agents", {
    method: "POST",
    body: {
      name: "famnocred", computerId: config.famComputerId, runtime: "fam",
      model: "cc_test", description: "no credential", startImmediately: true,
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.agent.cloudCredential.source, "none");
  await until(() => {
    const row = app.db.prepare("SELECT status FROM member WHERE id=?").get(created.body.agent.id);
    return row?.status === "inactive";
  }, "start rejected");
  const agents = await request(base, "/api/agents");
  const view = agents.body.agents.find((agent) => agent.id === created.body.agent.id);
  assert.equal(view.lifecycleState, "start_failed");
});

// ---- API：probe / POST 带凭证 / PATCH 语义 ----

test("probe validates draft credentials; POST stores masked; PATCH keeps/deletes", async (t) => {
  const jwt = fakeJwt(41);
  const fam = await startMockFam(t, jwt);
  const { app, base } = await setupApp(t);
  // probe：正确凭证通过，错误凭证 401 当场报错。
  const ok = await request(base, "/api/cloud-credential/probe", {
    method: "POST",
    body: { runtime: "fam", baseUrl: fam.url, secret: jwt, userId: "69929", agentCode: "cc_test" },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.credentialId, "41");
  const bad = await request(base, "/api/cloud-credential/probe", {
    method: "POST",
    body: { runtime: "fam", baseUrl: fam.url, secret: fakeJwt(99), userId: "69929", agentCode: "cc_test" },
  });
  assert.equal(bad.body.ok, false);
  assert.equal(bad.body.status, 401);
  assert.equal(JSON.stringify(bad.body).includes(fakeJwt(99)), false);
  // probe 非法 env → 400（不发网络请求）。
  const badEnv = await request(base, "/api/cloud-credential/probe", {
    method: "POST",
    body: { runtime: "fam", env: "staging", secret: jwt, agentCode: "cc_test" },
  });
  assert.equal(badEnv.status, 400);
  assert.equal(badEnv.body.code, "invalid_cloud_credential");
  // POST 带凭证 + 立即启动 → card 探活通过 → running。
  const created = await request(base, "/api/agents", {
    method: "POST",
    body: {
      name: "famcred", computerId: config.famComputerId, runtime: "fam",
      model: "cc_test", description: "with credential", startImmediately: true,
      cloudCredential: { baseUrl: fam.url, secret: jwt, userId: "69929" },
    },
  });
  assert.equal(created.status, 201);
  const agentId = created.body.agent.id;
  assert.equal(created.body.agent.cloudCredential.source, "agent");
  assert.equal(created.body.agent.cloudCredential.credentialId, "41");
  assert.equal(JSON.stringify(created.body).includes(jwt), false);
  await until(() => {
    const agents = app.hub.snapshot().agents;
    return agents.find((agent) => agent.id === agentId)?.started;
  }, "agent started with per-agent credential");
  assert.equal(fam.hits.some((hit) => hit.auth === `Bearer ${jwt}` && hit.userId === "69929"), true);
  // probe 编辑态：secret 留空 + agentId → 用已存凭证。
  const storedProbe = await request(base, "/api/cloud-credential/probe", {
    method: "POST",
    body: { runtime: "fam", agentId, agentCode: "cc_test" },
  });
  assert.equal(storedProbe.body.ok, true);
  // PATCH secret 留空 → 保持不变；restartRequired（在跑 + 凭证变更）。
  const keep = await request(base, `/api/agents/${agentId}`, {
    method: "PATCH",
    body: { cloudCredential: { secret: "", userId: "69929" } },
  });
  assert.equal(keep.status, 200);
  assert.equal(keep.body.restartRequired, false);
  assert.equal(getCloudCredential(app.db, agentId).secret, jwt);
  const rotate = await request(base, `/api/agents/${agentId}`, {
    method: "PATCH",
    body: { cloudCredential: { secret: fakeJwt(42) } },
  });
  assert.equal(rotate.body.restartRequired, true);
  assert.equal(rotate.body.agent.cloudCredential.credentialId, "42");
  assert.equal(JSON.stringify(rotate.body).includes(fakeJwt(42)), false);
  // PATCH null → 删除回退 env（本测试无 env → source none）。
  const cleared = await request(base, `/api/agents/${agentId}`, {
    method: "PATCH",
    body: { cloudCredential: null },
  });
  assert.equal(cleared.body.agent.cloudCredential.source, "none");
  assert.equal(getCloudCredential(app.db, agentId), null);
  // 删除后再 PATCH 空 secret 且无 env → 完整性校验拒绝。
  const rejected = await request(base, `/api/agents/${agentId}`, {
    method: "PATCH",
    body: { cloudCredential: { secret: "" } },
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, "cloud_credential_required");
});

test("devix probe and per-agent credential creation", async (t) => {
  const devix = await startMockDevix(t, "tok-a");
  const { base } = await setupApp(t);
  const ok = await request(base, "/api/cloud-credential/probe", {
    method: "POST",
    body: { runtime: "cloudagent", baseUrl: devix.url, secret: "tok-a" },
  });
  assert.equal(ok.body.ok, true);
  const bad = await request(base, "/api/cloud-credential/probe", {
    method: "POST",
    body: { runtime: "cloudagent", baseUrl: devix.url, secret: "tok-b" },
  });
  assert.equal(bad.body.ok, false);
  assert.equal(bad.body.status, 401);
  const missing = await request(base, "/api/agents", {
    method: "POST",
    body: {
      name: "devixnocred", computerId: config.cloudComputerId, runtime: "cloudagent",
      model: "default", description: "devix", cloudCredential: { baseUrl: devix.url },
    },
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "cloud_credential_required");
  const created = await request(base, "/api/agents", {
    method: "POST",
    body: {
      name: "devixcred", computerId: config.cloudComputerId, runtime: "cloudagent",
      model: "default", description: "devix",
      cloudCredential: { baseUrl: devix.url, secret: "tok-a" },
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.agent.cloudCredential.configured, true);
  assert.equal(created.body.agent.cloudCredential.secretTail, "ok-a");
  assert.equal(JSON.stringify(created.body).includes("tok-a"), false);
});

// ---- runner 级：双 agent 凭证隔离 + 换凭证清 context ----

function famRunnerHarness(t, db) {
  const frames = [];
  const built = [];
  const streams = [];
  const runner = createFamRunner({
    db,
    publicUrl: "http://localhost:0",
    famConfig: {
      baseUrl: "", jwt: "", userId: "", agentCode: "",
      requestTimeoutMs: 1000, sseReadTimeoutMs: 1000,
      backoffBaseMs: 5, backoffMaxMs: 20, maxBusyRetries: 3, maxSendRetries: 2,
    },
    clientFor: (cred) => {
      built.push(cred);
      return {
        async agentCard(agentCode) { return { name: agentCode }; },
        async streamMessage(args) {
          streams.push({ jwt: cred.jwt, userId: cred.userId, agentCode: args.agentCode, useSandbox: Boolean(cred.useSandbox), contextId: args.contextId ?? null, text: args.text });
          args.onEvent({ task: { id: `task-${streams.length}`, contextId: `ctx-${cred.jwt.slice(-6)}` } });
          return { state: "COMPLETED", taskId: `task-${streams.length}`, contextId: `ctx-${cred.jwt.slice(-6)}`, text: "ok", rpcError: null };
        },
      };
    },
    receiveFrame: (frame) => frames.push(frame),
    replay: () => {},
    fanout: async () => ({}),
    noteSend: () => {},
    consumeResponded: () => {},
  });
  t.after(() => runner.close());
  return { runner, frames, built, streams };
}

function startFrame(runner, agent, model) {
  const sent = runner.send(agent.id, { type: "agent:start", agentId: agent.id, launchId: uuid(), config: { model } }, agent);
  assert.equal(sent, 1);
  return until(() => runner.isStarted(agent.id), `${agent.name} started`);
}

function deliverTo(db, runner, agent, general, content) {
  const human = getMemberByName(db, "chencheng");
  const { message } = appendMessage(db, { channelId: general.id, senderId: human.id, senderType: "human", content });
  const deliveryId = uuid();
  const timestamp = new Date().toISOString();
  db.prepare(
    `INSERT INTO delivery (id,message_id,agent_id,seq,state,inbox_state,attempts,created_at,updated_at)
     VALUES (?,?,?,?, 'delivered','pending',1,?,?)`,
  ).run(deliveryId, message.id, agent.id, 1, timestamp, timestamp);
  const sent = runner.send(agent.id, {
    type: "agent:deliver", agentId: agent.id, seq: 1, deliveryId,
    message: {
      seq: 1, message_id: message.id, timestamp, sender_type: "human", sender_name: human.name,
      sender_description: null, channel_type: "channel", channel_name: general.name, content, attachments: [],
    },
  }, agent);
  assert.equal(sent, 1);
  return deliveryId;
}

test("two fam agents use isolated per-agent credentials; rotation clears contexts", async (t) => {
  const db = seededDb(t);
  const { general, agent: a1 } = makeAgent(db, "fama", config.famComputerId, { runtime: "fam", model: "code_a" });
  const { agent: a2 } = makeAgent(db, "famb", config.famComputerId, { runtime: "fam", model: "code_b" });
  saveCloudCredential(db, a1.id, "fam", { baseUrl: "https://fam-a.example.com", secret: fakeJwt(1), userId: "11" });
  saveCloudCredential(db, a2.id, "fam", { baseUrl: "https://fam-b.example.com", secret: fakeJwt(2), userId: "22" });
  const { runner, built, streams } = famRunnerHarness(t, db);
  await startFrame(runner, a1, "code_a");
  await startFrame(runner, a2, "code_b");
  assert.equal(built.length, 2);
  assert.deepEqual(built.map((cred) => cred.jwt).sort(), [fakeJwt(1), fakeJwt(2)].sort());
  const states = db.prepare("SELECT agent_id,credential_id,user_id,env FROM fam_agent_state ORDER BY agent_id").all();
  assert.equal(states.length, 2);
  assert.deepEqual(states.map((row) => row.credential_id).sort(), ["1", "2"]);
  deliverTo(db, runner, a1, general, "hello a");
  await until(() => streams.length >= 1, "a1 stream");
  assert.equal(streams[0].jwt, fakeJwt(1));
  assert.equal(streams[0].agentCode, "code_a");
  await until(() => db.prepare("SELECT context_id FROM fam_context_map WHERE agent_id=?").get(a1.id)?.context_id, "a1 context persisted");
  // 换凭证 → 重启后旧 context 全部失效（persistAgentState 维度变更）。
  saveCloudCredential(db, a1.id, "fam", { baseUrl: "https://fam-a.example.com", secret: fakeJwt(3), userId: "11" });
  runner.send(a1.id, { type: "agent:stop", agentId: a1.id }, a1);
  await until(() => !runner.isStarted(a1.id), "a1 stopped");
  await startFrame(runner, a1, "code_a");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM fam_context_map WHERE agent_id=?").get(a1.id).count, 0);
  assert.equal(db.prepare("SELECT credential_id FROM fam_agent_state WHERE agent_id=?").get(a1.id).credential_id, "3");
  deliverTo(db, runner, a1, general, "hello again");
  await until(() => streams.length >= 2, "a1 second stream");
  assert.equal(streams.at(-1).jwt, fakeJwt(3));
  // a2 不受影响。
  assert.equal(db.prepare("SELECT credential_id FROM fam_agent_state WHERE agent_id=?").get(a2.id).credential_id, "2");
});

test("fam sandbox toggle rebuilds context and re-injects the mode addendum", async (t) => {
  const db = seededDb(t);
  const { general, agent } = makeAgent(db, "famsandbox", config.famComputerId, { runtime: "fam", model: "code_s" });
  saveCloudCredential(db, agent.id, "fam", { baseUrl: "https://fam-s.example.com", secret: fakeJwt(9), userId: "99" });
  const { runner, frames, built, streams } = famRunnerHarness(t, db);
  await startFrame(runner, agent, "code_s");
  // 首轮（不带容器）：注入顾问人设，context 落库标记模式 0。
  deliverTo(db, runner, agent, general, "first");
  await until(() => streams.length >= 1, "first stream");
  assert.equal(streams[0].contextId, null);
  assert.equal(streams[0].useSandbox, false);
  assert.match(streams[0].text, /顾问/);
  await until(() => db.prepare("SELECT context_id FROM fam_context_map WHERE agent_id=?").get(agent.id)?.context_id, "context persisted");
  assert.equal(db.prepare("SELECT use_sandbox FROM fam_context_map WHERE agent_id=?").get(agent.id).use_sandbox, 0);
  // 第二轮：续聊复用 context，不重复注入 addendum。
  deliverTo(db, runner, agent, general, "second");
  await until(() => streams.length >= 2, "second stream");
  assert.ok(streams[1].contextId);
  assert.doesNotMatch(streams[1].text, /顾问/);
  // 勾选容器（走 API 同款合并路径，同凭证行 credential_id 不变）→ 重启后旧 context 必须重建。
  const merged = normalizeCredentialInput("fam", { useSandbox: true }, { existing: getCloudCredential(db, agent.id) });
  saveCloudCredential(db, agent.id, "fam", merged);
  runner.send(agent.id, { type: "agent:stop", agentId: agent.id }, agent);
  await until(() => !runner.isStarted(agent.id), "stopped");
  await startFrame(runner, agent, "code_s");
  deliverTo(db, runner, agent, general, "third");
  await until(() => streams.length >= 3, "third stream");
  assert.equal(streams[2].contextId, null);
  assert.equal(streams[2].useSandbox, true);
  assert.match(streams[2].text, /沙箱容器/);
  assert.match(streams[2].text, /轮间回收/);
  await until(() => db.prepare("SELECT use_sandbox FROM fam_context_map WHERE agent_id=?").get(agent.id)?.use_sandbox === 1, "sandbox mode persisted");
  // 同凭证不同模式 → 两个 client；活动流有模式切换提示。
  assert.deepEqual(built.map((cred) => Boolean(cred.useSandbox)), [false, true]);
  assert.ok(frames.some((frame) => frame.type === "agent:activity" && /mode switched to sandbox container/.test(frame.detail || "")));
  // 沙箱模式下续聊同样复用新 context。
  deliverTo(db, runner, agent, general, "fourth");
  await until(() => streams.length >= 4, "fourth stream");
  assert.ok(streams[3].contextId);
  assert.doesNotMatch(streams[3].text, /沙箱容器/);
});

// ---- runner 级：Devix 换凭证作废 session / 无凭证启动失败 ----

function devixMockClient(sessions) {
  let bootEvents = 1;
  return {
    async createWorkspace() { return {}; },
    async createSession() {
      const sessionId = `sess-${sessions.length + 1}`;
      sessions.push(sessionId);
      return { session_id: sessionId };
    },
    async getSession(sessionId) { return { session_id: sessionId }; },
    async sendMessage() { return {}; },
    async events() {
      // 首轮系统提示词产生过事件 → waitForFirstTurn 立即通过。
      if (bootEvents > 0) {
        bootEvents -= 1;
        return { events: [{ type: "text", content: "ready", cursor: 1 }], has_more: false, is_processing: false };
      }
      return { events: [], has_more: false, is_processing: false };
    },
    async stop() { return {}; },
    async uploadFile() { return {}; },
  };
}

test("devix credential rotation invalidates the old session", async (t) => {
  const db = seededDb(t);
  const { agent } = makeAgent(db, "devixrot", config.cloudComputerId, { runtime: "cloudagent", model: "default" });
  saveCloudCredential(db, agent.id, "cloudagent", { baseUrl: "https://devix-a.example.com", secret: "tok-a", userId: null });
  const sessionsA = [];
  const sessionsB = [];
  const built = [];
  const frames = [];
  const runner = createCloudAgentRunner({
    db,
    publicUrl: "http://server.test",
    cloudConfig: { baseUrl: "", token: "", workspace: "/ws", provider: "claude", model: "", pollMs: 5 },
    clientFor: (cred) => {
      built.push(cred);
      return devixMockClient(cred.token === "tok-a" ? sessionsA : sessionsB);
    },
    buildSystemPrompt: () => "PROMPT",
    receiveFrame: (frame) => frames.push(frame),
    replay: () => {},
    pollMs: 5,
    startTimeoutMs: 500,
    sleep: async () => {},
  });
  t.after(() => runner.close());
  runner.send(agent.id, { type: "agent:start", agentId: agent.id, launchId: uuid(), config: {} }, agent);
  await until(() => runner.isStarted(agent.id), "devix started");
  assert.equal(sessionsA.length, 1);
  const firstSession = db.prepare("SELECT session_id,credential_fingerprint FROM cloud_agent_state WHERE agent_id=?").get(agent.id);
  assert.equal(firstSession.session_id, "sess-1");
  assert.ok(firstSession.credential_fingerprint);
  runner.send(agent.id, { type: "agent:stop", agentId: agent.id }, agent);
  await until(() => !runner.isStarted(agent.id), "devix stopped");
  // 换凭证（换沙箱）→ 旧 session 作废，新 client 重建会话。
  saveCloudCredential(db, agent.id, "cloudagent", { baseUrl: "https://devix-b.example.com", secret: "tok-b", userId: null });
  runner.send(agent.id, { type: "agent:start", agentId: agent.id, launchId: uuid(), config: {} }, agent);
  await until(() => runner.isStarted(agent.id), "devix restarted");
  assert.equal(sessionsB.length, 1);
  const secondSession = db.prepare("SELECT session_id,credential_fingerprint FROM cloud_agent_state WHERE agent_id=?").get(agent.id);
  assert.equal(secondSession.session_id, "sess-1"); // B 沙箱自己的第一个 session
  assert.notEqual(secondSession.credential_fingerprint, firstSession.credential_fingerprint);
  assert.equal(built.length, 2);
});

test("devix start without credential fails with a clear reason", async (t) => {
  const db = seededDb(t);
  const { agent } = makeAgent(db, "devixbare", config.cloudComputerId, { runtime: "cloudagent", model: "default" });
  const frames = [];
  const runner = createCloudAgentRunner({
    db,
    publicUrl: "http://server.test",
    cloudConfig: { baseUrl: "", token: "", workspace: "/ws", provider: "claude", model: "", pollMs: 5 },
    buildSystemPrompt: () => "PROMPT",
    receiveFrame: (frame) => frames.push(frame),
    replay: () => {},
    pollMs: 5,
    startTimeoutMs: 500,
    sleep: async () => {},
  });
  t.after(() => runner.close());
  runner.send(agent.id, { type: "agent:start", agentId: agent.id, launchId: uuid(), config: {} }, agent);
  await until(() => frames.some((frame) => frame.type === "agent:status" && frame.status === "inactive"), "inactive status");
  const failure = frames.find((frame) => frame.type === "agent:activity" && frame.detailKind === "computer_operation_failed");
  assert.match(failure.detail, /missing credential/);
  assert.equal(runner.isStarted(agent.id), false);
});