import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../src/index.js";
import { config } from "../src/config.js";
import { getMemberByName } from "../src/members.js";
import { connectDaemonSocket } from "./daemonClient.js";
import { adminToken, withAdminAuth } from "./authHelper.js";

let authToken = null;

async function setup(t) {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  authToken = adminToken(app);
  const address = app.server.address();
  const base = `http://127.0.0.1:${address.port}`;
  const agent = getMemberByName(app.db, "coder");
  return { app, base, agent };
}

async function request(base, path, { method = "GET", body, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...withAdminAuth(authToken, headers),
    },
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
  };
}

function agentHeaders(agent) {
  return { "X-Agent-Id": agent.id };
}

async function eventually(check, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(20);
  }
  throw lastError || new Error("condition was not met before timeout");
}

test("device login, server discovery, attach, preflight, and runner roster match the CLI contract", async (t) => {
  const { app, base, agent } = await setup(t);
  const grant = await request(base, "/api/auth/device/authorize", { method: "POST", body: {} });
  assert.equal(grant.status, 201);
  assert.equal(typeof grant.body.deviceCode, "string");
  assert.equal(typeof grant.body.userCode, "string");
  assert.equal(grant.body.interval, 1);

  const pending = await request(base, "/api/auth/device/token", {
    method: "POST",
    body: { deviceCode: grant.body.deviceCode },
  });
  assert.equal(pending.status, 400);
  assert.deepEqual(pending.body, { code: "authorization_pending" });

  // A logged-in user must explicitly approve the device before a token is issued (real approval flow, not auto-approve).
  const approved = await request(base, "/api/auth/device/approve", {
    method: "POST",
    body: { userCode: grant.body.userCode },
  });
  assert.equal(approved.status, 200);

  const token = await request(base, "/api/auth/device/token", {
    method: "POST",
    body: { deviceCode: grant.body.deviceCode },
  });
  assert.equal(token.status, 200);
  assert.equal(token.body.userId, config.humanId);
  assert.equal(typeof token.body.accessToken, "string");

  const auth = { Authorization: `Bearer ${token.body.accessToken}` };
  const me = await request(base, "/api/auth/me", { headers: auth });
  assert.equal(me.status, 200);
  assert.equal(me.body.id, config.humanId);
  assert.equal(me.body.name, "chencheng");

  const servers = await request(base, "/api/servers/", { headers: auth });
  assert.equal(servers.status, 200);
  assert.deepEqual(servers.body, [{
    id: config.serverId,
    slug: "/demo",
    name: "demo",
    role: "owner",
  }]);

  const attach = await request(base, "/api/computer/attach", {
    method: "POST",
    headers: auth,
    body: { serverSlug: "/demo", name: "test-computer" },
  });
  assert.equal(attach.status, 201);
  assert.match(attach.body.apiKey, /^sk_computer_[a-f0-9]{56}$/);
  assert.notEqual(attach.body.apiKey, config.computerApiKey);
  assert.notEqual(attach.body.machineId, config.machineId);
  assert.equal(attach.body.resumed, false);
  assert.equal(typeof attach.body.serverMachineId, "string");
  const stored = app.db.prepare("SELECT api_key,api_key_hash FROM computer WHERE id=?").get(attach.body.machineId);
  assert.equal(stored.api_key, null);
  assert.equal(typeof stored.api_key_hash, "string");

  const denied = await request(base, "/internal/computer/preflight", { method: "POST", body: {} });
  assert.equal(denied.status, 401);
  const preflight = await request(base, "/internal/computer/preflight", {
    method: "POST",
    headers: { Authorization: `Bearer ${attach.body.apiKey}` },
    body: {},
  });
  assert.equal(preflight.status, 200);
  assert.deepEqual(preflight.body, { ok: true, serverId: config.serverId, serverSlug: "demo" });

  const emptyRunners = await request(base, "/internal/computer/runners", {
    headers: { Authorization: `Bearer ${attach.body.apiKey}` },
  });
  assert.equal(emptyRunners.status, 200);
  assert.deepEqual(emptyRunners.body.runners, []);
  const runners = await request(base, "/internal/computer/runners", {
    headers: { Authorization: `Bearer ${config.computerApiKey}` },
  });
  assert.equal(runners.status, 200);
  assert.deepEqual(runners.body.whitelist, []);
  assert.equal(runners.body.runners.length, 1);
  assert.equal(runners.body.runners[0].agentId, agent.id);
  assert.ok(app.db.prepare("SELECT 1 FROM computer WHERE id=?").get(config.machineId));

  const resumed = await request(base, "/api/computer/attach", {
    method: "POST",
    headers: auth,
    body: { serverSlug: "/demo", name: "test-computer" },
  });
  assert.equal(resumed.body.machineId, attach.body.machineId);
  assert.equal(resumed.body.serverMachineId, attach.body.serverMachineId);
  assert.equal(resumed.body.resumed, true);
  assert.notEqual(resumed.body.apiKey, attach.body.apiKey);
  const oldKey = await request(base, "/internal/computer/preflight", {
    method: "POST",
    headers: { Authorization: `Bearer ${attach.body.apiKey}` },
    body: {},
  });
  assert.equal(oldKey.status, 401);

  const unicode = await request(base, "/api/computer/attach", {
    method: "POST",
    headers: auth,
    body: { serverSlug: "/demo", name: "构建机器2号" },
  });
  assert.equal(unicode.status, 201);
  assert.equal(unicode.body.resumed, false);

  app.db.prepare(
    "INSERT INTO computer (id,server_id,server_machine_id,name,created_at) VALUES (?,?,?,?,?)",
  ).run("legacy-dotted", config.serverId, "legacy-dotted-server", "build.machine", new Date().toISOString());
  const legacy = await request(base, "/api/computer/attach", {
    method: "POST",
    headers: auth,
    body: { serverSlug: "/demo", name: "build.machine" },
  });
  assert.equal(legacy.status, 201);
  assert.equal(legacy.body.machineId, "legacy-dotted");
  assert.equal(legacy.body.resumed, true);

  const newDotted = await request(base, "/api/computer/attach", {
    method: "POST",
    headers: auth,
    body: { serverSlug: "/demo", name: "new.build.machine" },
  });
  assert.equal(newDotted.status, 400);
  assert.equal(newDotted.body.code, "invalid_attach_request");
});

test("agent server, events, history, send, resolve, and MCP routes complete the S0 HTTP loop", async (t) => {
  const { app, base, agent } = await setup(t);
  const headers = agentHeaders(agent);

  const unauthenticated = await request(base, "/internal/agent-api/server");
  assert.equal(unauthenticated.status, 401);
  const unknown = await request(base, "/internal/agent-api/not-a-route", { headers });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.ok, undefined);

  const server = await request(base, "/internal/agent-api/server", { headers });
  assert.equal(server.status, 200);
  assert.equal(server.body.runtimeContext.agentId, agent.id);
  assert.equal(server.body.runtimeContext.serverId, config.serverId);
  assert.equal(server.body.channels[0].name, "ALL");
  assert.equal(server.body.agents[0].name, "coder");
  assert.equal(server.body.humans[0].name, "chencheng");

  const tools = await request(base, "/internal/agent-api/mcp/tools", { headers });
  assert.equal(tools.status, 200);
  assert.deepEqual(tools.body, { catalogVersion: 1, tools: [] });

  const resolved = await request(base, "/internal/agent-api/resolve-channel", {
    method: "POST",
    headers,
    body: { target: "#general" },
  });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.channelId, "66666666-6666-6666-6666-666666666666");

  const delivered = await request(base, "/_ctl/deliver", {
    method: "POST",
    body: { content: "@coder hello agent" },
  });
  assert.equal(delivered.status, 200);
  assert.equal(delivered.body.messageSeq, 1);
  assert.equal(delivered.body.fanout.length, 1);
  assert.equal(delivered.body.fanout[0].deliverySeq, 1);
  assert.equal(delivered.body.fanout[0].sent, false);

  const events = await request(base, "/internal/agent-api/events", { headers });
  assert.equal(events.status, 200);
  assert.equal(events.body.events.length, 1);
  assert.equal(events.body.events[0].content, "@coder hello agent");
  assert.equal(events.body.events[0].mentioned, true);
  assert.deepEqual(events.body.events[0].mentioned_ids, [agent.id]);
  assert.equal(events.body.last_seen_seq, 1);
  assert.equal(events.body.last_seen_msgId, delivered.body.messageId);
  assert.equal(events.body.wake_reason, "message");
  const drained = await request(base, "/internal/agent-api/events", { headers });
  assert.equal(drained.body.events.length, 0);
  assert.equal(drained.body.last_seen_seq, 1);
  assert.equal(drained.body.wake_reason, null);
  assert.equal(app.db.prepare("SELECT inbox_state FROM delivery").get().inbox_state, "drained");

  const sendBody = {
    target: "#general",
    content: "hello human",
    idempotencyKey: "agent-send-1",
  };
  const sent = await request(base, "/internal/agent-api/send", { method: "POST", headers, body: sendBody });
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.body, {
    ok: true,
    state: "sent",
    messageId: sent.body.messageId,
    messageSeq: 2,
    awaitHuman: false,
    routeState: null,
  });
  const retry = await request(base, "/internal/agent-api/send", { method: "POST", headers, body: sendBody });
  assert.equal(retry.body.messageId, sent.body.messageId);
  assert.equal(retry.body.messageSeq, 2);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM message").get().count, 3);
  const noEcho = await request(base, "/internal/agent-api/events", { headers });
  assert.equal(noEcho.body.events.length, 0);

  const history = await request(base, "/internal/agent-api/history?channel=%23general&limit=50", { headers });
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.messages.map((message) => message.content), ["@coder hello agent", "hello human"]);
  assert.equal(history.body.has_more, false);
  assert.equal(history.body.has_older, false);
  assert.equal(history.body.has_newer, false);
  assert.equal("mentioned" in history.body.messages[0], false);
  assert.equal("mentioned_ids" in history.body.messages[0], false);
  assert.equal("mentions" in history.body.messages[0], false);
  assert.equal("non_member_mentions" in history.body.messages[0], false);
  assert.equal("parent_channel_name" in history.body.messages[0], false);
});

test("daemon WebSocket authenticates its machine, persists ready metadata, and ACKs deliveries", async (t) => {
  const { app, base, agent } = await setup(t);
  await assert.rejects(connectDaemonSocket(app, null), (error) => {
    assert.equal(error.statusCode, 401);
    return true;
  });
  const ws = await connectDaemonSocket(app, config.computerApiKey);
  const { frames } = ws;

  try {
    const context = await eventually(() => frames.find((frame) => frame.type === "machine:context"));
    assert.equal(context.machineId, config.machineId);
    assert.equal(context.serverId, config.serverId);
    assert.equal(app.hub.snapshot().computers.find((computer) => computer.id === config.machineId).status, "connecting");

    ws.send({
      type: "ready",
      runtimes: ["codex", "pi"],
      runningAgents: [agent.id],
      hostname: "test-host",
      os: "test-os",
      daemonVersion: "1.2.3",
    });
    await eventually(() => app.hub.snapshot().computers.find((computer) => computer.id === config.machineId)?.ready);
    const computer = app.db.prepare("SELECT * FROM computer WHERE id=?").get(config.machineId);
    assert.deepEqual(JSON.parse(computer.runtimes_json), ["codex", "pi"]);
    assert.equal(computer.hostname, "test-host");
    assert.equal(computer.os, "test-os");
    assert.equal(computer.daemon_version, "1.2.3");
    assert.equal(typeof computer.ready_at, "string");

    const started = await request(base, "/_ctl/start", { method: "POST", body: { agent: "coder" } });
    assert.equal(started.status, 200);
    assert.equal(started.body.sent, 1);
    const start = await eventually(() => frames.find((frame) => frame.type === "agent:start"));
    assert.equal(start.agentId, agent.id);
    assert.equal(start.config.agentCredentialKey, agent.credential_key);
    assert.equal(start.config.name, "coder");

    const delivered = await request(base, "/_ctl/deliver", {
      method: "POST",
      body: { content: "@coder over websocket" },
    });
    assert.equal(delivered.body.fanout[0].sent, true);
    const delivery = await eventually(() => frames.find((frame) => frame.type === "agent:deliver"));
    assert.equal(delivery.agentId, agent.id);
    assert.equal(delivery.seq, 1);
    assert.equal(delivery.message.seq, 1);
    assert.equal(delivery.message.content, "@coder over websocket");

    ws.send(JSON.stringify({
      type: "agent:deliver:ack",
      agentId: agent.id,
      seq: delivery.seq,
      deliveryId: delivery.deliveryId,
    }));
    await eventually(() => app.db.prepare(
      "SELECT state FROM delivery WHERE id=? AND state='acked'",
    ).get(delivery.deliveryId));
    assert.equal(app.db.prepare(
      "SELECT last_read_seq FROM member_read WHERE member_id=?",
    ).get(agent.id), undefined);

    ws.send(JSON.stringify({ type: "agent:session", agentId: agent.id, sessionId: "session-1" }));
    ws.send(JSON.stringify({ type: "agent:activity", agentId: agent.id, detail: "thinking" }));
    await eventually(() => app.hub.snapshot().agents[0].sessionId === "session-1");
    assert.equal(app.hub.snapshot().agents[0].sessionId, "session-1");
    assert.equal(app.hub.snapshot().inbound.some((frame) => frame.type === "agent:activity"), true);
  } finally {
    await ws.close();
  }
});

test("the /device link serves a self-contained approval page without login", async (t) => {
  const { base } = await setup(t);
  const response = await fetch(`${base}/device?code=ABCD-5545`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  const html = await response.text();
  // 自足授权页：登录、拉取待授权、批准都在页内同源完成，无需另找 Web 控制台入口。
  assert.ok(html.includes("/api/auth/login"));
  assert.ok(html.includes("/api/auth/device/requests"));
  assert.ok(html.includes("/api/auth/device/approve"));
  assert.ok(html.includes('id="approve"'));
  // 设备码由页内脚本从 URL 读取并经 textContent 注入，服务端不内嵌（无 XSS 面）。
  assert.ok(!html.includes("ABCD-5545"));
  // 复用 Web 控制台登录态：优先读 localStorage agora-token，免二次登录；
  // 无会话时提供「去控制台批准」跳转（跨 origin 直链场景）。
  assert.ok(html.includes("localStorage.getItem('agora-token')"));
  assert.ok(html.includes('id="console-link"'));
  // 未登录时授权 API 401，页面据此回退到登录表单。
  const unauthenticated = await fetch(`${base}/api/auth/device/requests`);
  assert.equal(unauthenticated.status, 401);
});
