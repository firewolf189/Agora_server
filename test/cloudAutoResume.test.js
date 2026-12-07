// 方案 A：云端 agent 开机自愈。服务端重启后，重启前仍 active 的云端 agent
// （Devix/FAM）应被自动拉起：Devix 走 cloud_agent_state 会话恢复（会话丢失则
// 重建），FAM 走 agent-card 探活 + fam_context_map 上下文恢复。本地 agent
// 由 daemon ready 帧对账，不在自愈范围。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/index.js";
import { openDatabase, now } from "../src/db.js";
import { config } from "../src/config.js";
import { upsertMember } from "../src/members.js";
import { saveCloudCredential } from "../src/cloudCredentials.js";

async function waitUntil(fn, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

// Devix OpenAPI stub：live-sess 可恢复，其余 GET session 404；POST /sessions
// 建 new-sess（其 events 首轮有一条事件，满足 waitForFirstTurn 终态判定）。
function startDevixStub() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const url = new URL(req.url, "http://stub");
      calls.push({ method: req.method, path: url.pathname });
      const send = (status, obj) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.method === "POST" && url.pathname === "/workspaces") {
        const name = JSON.parse(body || "{}").name || "";
        return send(200, { path: `/sandbox${name}` });
      }
      if (req.method === "POST" && url.pathname === "/files/upload") return send(200, { ok: true });
      if (req.method === "POST" && url.pathname === "/sessions") return send(200, { session_id: "new-sess" });
      const match = url.pathname.match(/^\/sessions\/([^/]+)(\/events|\/messages|\/stop)?$/);
      if (match) {
        const sessionId = decodeURIComponent(match[1]);
        const sub = match[2] || "";
        if (req.method === "GET" && !sub) {
          if (sessionId === "live-sess") return send(200, { session_id: sessionId });
          return send(404, { message: "session gone" });
        }
        if (req.method === "GET" && sub === "/events") {
          const after = Number(url.searchParams.get("after") || 0);
          if (sessionId === "new-sess" && after < 1) {
            return send(200, {
              events: [{ type: "text", content: "ready", cursor: 1, timestamp: new Date().toISOString() }],
              has_more: false,
              is_processing: false,
            });
          }
          return send(200, { events: [], has_more: false, is_processing: false });
        }
        if (req.method === "POST" && (sub === "/messages" || sub === "/stop")) return send(200, { ok: true });
      }
      send(404, { message: "not found" });
    });
  });
  return { calls, server, url: listen(server) };
}

function startFamStub() {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push({ method: req.method, path: req.url });
    if (req.method === "GET" && /\/a2a\/agents\/[^/]+\/\.well-known\/agent-card\.json$/.test(req.url)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: "FAM Stub", capabilities: { streaming: true } }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "not found" }));
  });
  return { calls, server, url: listen(server) };
}

function fakeJwt(credentialId) {
  return `header.${Buffer.from(JSON.stringify({ credential_id: credentialId })).toString("base64url")}.signature`;
}

function seedAgent(db, { name, computerId, runtime, status, model = "default" }) {
  return upsertMember(db, {
    kind: "agent",
    name,
    credentialKey: `tok-${name}`,
    computerId,
    runtime,
    model,
    status,
  });
}

function seedDevixState(db, agentId, sessionId, workspacePath = "workspace/agora-cloudy") {
  db.prepare(
    `INSERT INTO cloud_agent_state (agent_id,session_id,workspace_path,provider,model,cursor,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(agentId, sessionId, workspacePath, "claude", "", 5, now(), now());
}

function lifecycleOf(app, agentId) {
  return app.hub.snapshot().agents.find((agent) => agent.id === agentId)?.lifecycleState;
}

test("resumeCloudAgents restores a live Devix session and only touches active cloud agents", async () => {
  const stub = startDevixStub();
  const baseUrl = await stub.url;
  const app = createApp({ dbPath: ":memory:", autoResumeCloudAgents: false });
  try {
    const cloudy = seedAgent(app.db, { name: "cloudy", computerId: config.cloudComputerId, runtime: "cloudagent", status: "active" });
    saveCloudCredential(app.db, cloudy.id, "cloudagent", { baseUrl, secret: "tok" });
    seedDevixState(app.db, cloudy.id, "live-sess");
    const sleepy = seedAgent(app.db, { name: "sleepy", computerId: config.cloudComputerId, runtime: "cloudagent", status: "inactive" });
    const local = seedAgent(app.db, { name: "localy", computerId: config.machineId, runtime: "codex", status: "active" });

    const result = app.hub.resumeCloudAgents();
    assert.equal(result.resumed, 1);
    await waitUntil(() => app.hub.isStarted(cloudy.id), "cloudy running");
    assert.equal(lifecycleOf(app, cloudy.id), "running");
    assert.equal(app.db.prepare("SELECT status FROM member WHERE id=?").get(cloudy.id).status, "active");
    // 会话恢复路径：GET 旧会话，绝不重建。
    assert.ok(stub.calls.some((call) => call.method === "GET" && call.path === "/sessions/live-sess"));
    assert.ok(!stub.calls.some((call) => call.method === "POST" && call.path === "/sessions"));
    assert.equal(app.db.prepare("SELECT session_id FROM cloud_agent_state WHERE agent_id=?").get(cloudy.id).session_id, "live-sess");
    // inactive 云端与 active 本地都不在自愈范围。
    assert.equal(app.hub.isStarted(sleepy.id), false);
    assert.equal(app.hub.isStarted(local.id), false);
    // 幂等：已在跑的不再重复拉起。
    assert.equal(app.hub.resumeCloudAgents().resumed, 0);
  } finally {
    await app.close();
    stub.server.close();
  }
});

test("resumeCloudAgents recreates the Devix session when the stored one is gone", async () => {
  const stub = startDevixStub();
  const baseUrl = await stub.url;
  const app = createApp({ dbPath: ":memory:", autoResumeCloudAgents: false });
  try {
    const cloudy = seedAgent(app.db, { name: "cloudy", computerId: config.cloudComputerId, runtime: "cloudagent", status: "active" });
    saveCloudCredential(app.db, cloudy.id, "cloudagent", { baseUrl, secret: "tok" });
    seedDevixState(app.db, cloudy.id, "dead-sess");

    assert.equal(app.hub.resumeCloudAgents().resumed, 1);
    await waitUntil(() => app.hub.isStarted(cloudy.id), "cloudy running on new session");
    assert.ok(stub.calls.some((call) => call.method === "GET" && call.path === "/sessions/dead-sess"));
    assert.ok(stub.calls.some((call) => call.method === "POST" && call.path === "/sessions"));
    assert.equal(app.db.prepare("SELECT session_id FROM cloud_agent_state WHERE agent_id=?").get(cloudy.id).session_id, "new-sess");
  } finally {
    await app.close();
    stub.server.close();
  }
});

test("resumeCloudAgents brings FAM agents back via agent-card probe and keeps contexts", async () => {
  const stub = startFamStub();
  const baseUrl = await stub.url;
  const app = createApp({ dbPath: ":memory:", autoResumeCloudAgents: false });
  try {
    const fam = seedAgent(app.db, { name: "famy", computerId: config.famComputerId, runtime: "fam", status: "active", model: "fam-code" });
    saveCloudCredential(app.db, fam.id, "fam", { baseUrl, secret: fakeJwt(7), userId: "1" });
    app.db.prepare(
      `INSERT INTO fam_context_map (agent_id,scope_key,context_id,busy_task_id,queue_json,use_sandbox,updated_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run(fam.id, "general", "ctx-1", null, "[]", 0, now());

    assert.equal(app.hub.resumeCloudAgents().resumed, 1);
    await waitUntil(() => app.hub.isStarted(fam.id), "famy running");
    assert.equal(lifecycleOf(app, fam.id), "running");
    assert.ok(stub.calls.some((call) => call.path.includes("/a2a/agents/fam-code/.well-known/agent-card.json")));
    assert.equal(app.db.prepare("SELECT context_id FROM fam_context_map WHERE agent_id=?").get(fam.id).context_id, "ctx-1");
    assert.equal(app.hub.resumeCloudAgents().resumed, 0);
  } finally {
    await app.close();
    stub.server.close();
  }
});

test("boot auto-resume fires without any manual call (restart rehearsal on a file DB)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-resume-"));
  const dbPath = path.join(dir, "rehearsal.sqlite");
  const stub = startDevixStub();
  const baseUrl = await stub.url;
  // 先用独立连接落库，模拟重启前仍在运行的云端 agent。
  const pre = openDatabase({ path: dbPath });
  const cloudy = seedAgent(pre, { name: "booty", computerId: config.cloudComputerId, runtime: "cloudagent", status: "active" });
  saveCloudCredential(pre, cloudy.id, "cloudagent", { baseUrl, secret: "tok" });
  seedDevixState(pre, cloudy.id, "live-sess", "workspace/agora-booty");
  pre.close();

  const app = createApp({ dbPath });
  try {
    await waitUntil(() => app.hub.isStarted(cloudy.id), "boot auto-resume");
    assert.equal(lifecycleOf(app, cloudy.id), "running");
    assert.ok(stub.calls.some((call) => call.method === "GET" && call.path === "/sessions/live-sess"));
  } finally {
    await app.close();
    stub.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("autoResumeCloudAgents:false disables the boot trigger", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-resume-off-"));
  const dbPath = path.join(dir, "rehearsal.sqlite");
  const stub = startDevixStub();
  const baseUrl = await stub.url;
  const pre = openDatabase({ path: dbPath });
  const cloudy = seedAgent(pre, { name: "booty", computerId: config.cloudComputerId, runtime: "cloudagent", status: "active" });
  saveCloudCredential(pre, cloudy.id, "cloudagent", { baseUrl, secret: "tok" });
  seedDevixState(pre, cloudy.id, "live-sess", "workspace/agora-booty");
  pre.close();

  const app = createApp({ dbPath, autoResumeCloudAgents: false });
  try {
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(app.hub.isStarted(cloudy.id), false);
    // 手动调用仍然可用。
    assert.equal(app.hub.resumeCloudAgents().resumed, 1);
    await waitUntil(() => app.hub.isStarted(cloudy.id), "manual resume");
  } finally {
    await app.close();
    stub.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resume reports a real failure when the cloud credential is incomplete", async () => {
  const stub = startDevixStub();
  const baseUrl = await stub.url;
  const app = createApp({ dbPath: ":memory:", autoResumeCloudAgents: false });
  try {
    const cloudy = seedAgent(app.db, { name: "cloudy", computerId: config.cloudComputerId, runtime: "cloudagent", status: "active" });
    // 有凭证行但 secret 缺失 → 启动失败必须如实落状态，而不是静默卡住。
    saveCloudCredential(app.db, cloudy.id, "cloudagent", { baseUrl, secret: null });

    assert.equal(app.hub.resumeCloudAgents().resumed, 1);
    await waitUntil(() => lifecycleOf(app, cloudy.id) === "start_failed", "start_failed surfaced");
    assert.equal(app.db.prepare("SELECT status FROM member WHERE id=?").get(cloudy.id).status, "inactive");
    assert.equal(app.hub.isStarted(cloudy.id), false);
  } finally {
    await app.close();
    stub.server.close();
  }
});