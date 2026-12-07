import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { ensureGeneral } from "../src/channels.js";
import { attachComputer } from "../src/computers.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { upsertMember } from "../src/members.js";
import { connectDaemonSocket } from "./daemonClient.js";
import { adminToken, withAdminAuth } from "./authHelper.js";

let authToken = null;

async function setup(t, options = {}) {
  const app = createApp({
    dbPath: ":memory:",
    publicUrl: "http://127.0.0.1:8787",
    ...options,
  });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  authToken = adminToken(app);
  app.db.prepare("UPDATE computer SET runtimes_json=? WHERE id=?")
    .run(JSON.stringify(["codex", "pi"]), config.machineId);
  return {
    app,
    base: `http://127.0.0.1:${app.server.address().port}`,
  };
}

async function request(base, path, { method = "GET", body, agent } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: withAdminAuth(authToken, {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...agent ? { "X-Agent-Id": agent.id } : {},
    }),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function eventually(check, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(20);
  }
  throw new Error("condition was not met before timeout");
}

test("machine resources create pending attach records without exposing credentials", async (t) => {
  const { app, base } = await setup(t);
  const initial = await request(base, "/api/computers");
  assert.equal(initial.status, 200);
  const local = initial.body.computers.find((computer) => computer.id === config.machineId);
  assert.equal(local.status, "offline");
  assert.equal(local.agentCount, 1);
  assert.deepEqual(local.runtimes, ["codex", "pi"]);
  assert.equal(local.apiKey, undefined);
  assert.equal(local.api_key, undefined);
  assert.equal(local.api_key_hash, undefined);

  const invalid = await request(base, "/api/computers", {
    method: "POST",
    body: { name: "not a safe machine name" },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_computer_name");

  const created = await request(base, "/api/computers", {
    method: "POST",
    body: { name: "build-machine" },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.computer.status, "waiting_attach");
  assert.equal(created.body.computer.online, false);
  assert.equal(created.body.computer.agentCount, 0);
  assert.equal(
    created.body.attach.command,
    "agora-computer attach /demo --server-url http://127.0.0.1:8787 --name build-machine",
  );
  assert.equal(created.body.attach.startCommand, "agora-computer start");
  assert.match(created.body.attach.loginCommand, /^agora-computer login /);

  const unicode = await request(base, "/api/computers", {
    method: "POST",
    body: { name: "构建机器2号" },
  });
  assert.equal(unicode.status, 201);
  assert.equal(unicode.body.computer.name, "构建机器2号");
  assert.match(unicode.body.attach.command, /--name 构建机器2号$/);

  const dotted = await request(base, "/api/computers", {
    method: "POST",
    body: { name: "new.build.machine" },
  });
  assert.equal(dotted.status, 400);
  assert.equal(dotted.body.code, "invalid_computer_name");

  const duplicate = await request(base, "/api/computers", {
    method: "POST",
    body: { name: "BUILD-MACHINE" },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, "computer_name_conflict");
  const stored = app.db.prepare("SELECT api_key,api_key_hash FROM computer WHERE id=?")
    .get(created.body.computer.id);
  assert.equal(stored.api_key, null);
  assert.equal(stored.api_key_hash, null);

  const listed = await request(base, "/api/computers");
  // 虚拟云机器常驻（与 env 解耦）：local + build-machine + 构建机器2号 + devix + fam。
  assert.equal(listed.body.computers.length, 5);
  assert.equal(listed.body.computers.some((computer) => computer.id === config.cloudComputerId), true);
  assert.equal(listed.body.computers.some((computer) => computer.id === config.famComputerId), true);
  assert.equal(JSON.stringify(listed.body).includes("api_key_hash"), false);
});

test("agent creation validates configuration, joins #ALL, and stays offline when start cannot be sent", async (t) => {
  const { app, base } = await setup(t);
  const invalidComputer = await request(base, "/api/agents", {
    method: "POST",
    body: { name: "reviewer", computerId: "missing", runtime: "pi", model: "deepseek" },
  });
  assert.equal(invalidComputer.status, 400);
  assert.equal(invalidComputer.body.code, "computer_not_found");

  const invalidRuntime = await request(base, "/api/agents", {
    method: "POST",
    body: { name: "reviewer", computerId: config.machineId, runtime: "unknown", model: "deepseek" },
  });
  assert.equal(invalidRuntime.status, 400);
  assert.equal(invalidRuntime.body.code, "invalid_runtime");

  const invalidModel = await request(base, "/api/agents", {
    method: "POST",
    body: { name: "reviewer", computerId: config.machineId, runtime: "pi", model: "" },
  });
  assert.equal(invalidModel.status, 400);
  assert.equal(invalidModel.body.code, "invalid_model");

  const created = await request(base, "/api/agents", {
    method: "POST",
    body: {
      name: "reviewer",
      displayName: "Review Agent",
      computerId: config.machineId,
      runtime: "pi",
      model: "deepseek-v4-flash-0731",
      description: "负责代码审查并输出可执行的修改建议。",
      startImmediately: true,
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.startResult.sent, 0);
  assert.equal(created.body.agent.status, "inactive");
  assert.equal(created.body.agent.started, false);
  assert.equal(created.body.agent.displayName, "Review Agent");
  assert.equal(created.body.agent.computerId, config.machineId);
  assert.equal(created.body.agent.computerName, "local-computer");
  assert.equal(created.body.agent.credential_key, undefined);
  const agentId = created.body.agent.id;
  const credential = app.db.prepare("SELECT credential_key FROM member WHERE id=?").get(agentId).credential_key;
  assert.match(credential, /^sk_agent_[a-f0-9]{56}$/);
  assert.equal(JSON.stringify(created.body).includes(credential), false);
  const general = ensureGeneral(app.db);
  assert.equal(general.name, "ALL");
  assert.ok(app.db.prepare(
    "SELECT 1 FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
  ).get(general.id, agentId));

  const duplicate = await request(base, "/api/agents", {
    method: "POST",
    body: { name: "REVIEWER", computerId: config.machineId, runtime: "pi", model: "deepseek" },
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, "agent_name_conflict");

  const offlineStart = await request(base, `/api/agents/${agentId}/start`, { method: "POST", body: {} });
  assert.equal(offlineStart.status, 200);
  assert.equal(offlineStart.body.sent, false);
  assert.equal(offlineStart.body.agent.started, false);
  assert.equal(offlineStart.body.agent.status, "inactive");

  const invalidName = await request(base, "/api/agents", {
    method: "POST",
    body: { name: "测试 2号", computerId: config.machineId, runtime: "pi", model: "deepseek" },
  });
  assert.equal(invalidName.status, 400);
  assert.equal(invalidName.body.code, "invalid_agent_name");

  const unicodeAgent = await request(base, "/api/agents", {
    method: "POST",
    body: {
      name: "测试2号",
      computerId: config.machineId,
      runtime: "pi",
      model: "deepseek",
      description: "负责中文任务处理。",
    },
  });
  assert.equal(unicodeAgent.status, 201);
  assert.equal(unicodeAgent.body.agent.name, "测试2号");
  assert.equal(unicodeAgent.body.agent.displayName, "测试2号");
  assert.equal(unicodeAgent.body.agent.started, false);
});

test("agent description is required when creating an agent", async (t) => {
  const { base } = await setup(t);
  const response = await request(base, "/api/agents", {
    method: "POST",
    body: {
      name: "missing-description",
      computerId: config.machineId,
      runtime: "pi",
      model: "deepseek",
      description: "  ",
    },
  });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, "description_required");
});

test("agent display names are normalized, unique, cross-checked, and released after soft deletion", async (t) => {
  const { app, base } = await setup(t);
  const create = (name, displayName) => request(base, "/api/agents", {
    method: "POST",
    body: {
      name,
      displayName,
      description: "负责验证展示名路由身份。",
      computerId: config.machineId,
      runtime: "pi",
      model: "deepseek",
    },
  });

  const first = await create("first_agent", " Ｐｒｏｄｕｃｔ＿Ｏｗｎｅｒ ");
  assert.equal(first.status, 201);
  const duplicate = await create("second_agent", "product_owner");
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, "duplicate_display_name");

  const accountOwner = await create("fin_rd", "Development_Agent");
  assert.equal(accountOwner.status, 201);
  const displayMatchesName = await create("third_agent", " fin_rd ");
  assert.equal(displayMatchesName.status, 409);
  assert.equal(displayMatchesName.body.code, "duplicate_display_name");
  const nameMatchesDisplay = await create("Development_Agent", "Unique Agent");
  assert.equal(nameMatchesDisplay.status, 409);
  assert.equal(nameMatchesDisplay.body.code, "duplicate_display_name");

  const editable = await create("editable_agent", "Editable Agent");
  assert.equal(editable.status, 201);
  const conflictingUpdate = await request(base, `/api/agents/${editable.body.agent.id}`, {
    method: "PATCH",
    body: { displayName: "PRODUCT_OWNER" },
  });
  assert.equal(conflictingUpdate.status, 409);
  assert.equal(conflictingUpdate.body.code, "duplicate_display_name");
  assert.equal(app.db.prepare("SELECT display_name FROM member WHERE id=?")
    .get(editable.body.agent.id).display_name, "Editable Agent");

  const normalizedSelfUpdate = await request(base, `/api/agents/${first.body.agent.id}`, {
    method: "PATCH",
    body: { displayName: "product_owner" },
  });
  assert.equal(normalizedSelfUpdate.status, 200);
  assert.equal(normalizedSelfUpdate.body.agent.displayName, "product_owner");

  const deleted = await request(base, `/api/agents/${editable.body.agent.id}`, { method: "DELETE" });
  assert.equal(deleted.status, 200);
  const reused = await create("replacement_agent", " editable agent ");
  assert.equal(reused.status, 201);
});

test("online agent start and stop report real daemon sends and update state only after receipts", async (t) => {
  // 本用例验证断连后立即判停的旧语义：注入极小宽限期，跳过 120s 等待。
  const { app, base } = await setup(t, { disconnectGraceMs: 30 });
  const daemon = await connectDaemonSocket(app, config.computerApiKey);
  try {
    await eventually(() => daemon.frames.find((frame) => frame.type === "machine:context"));
    daemon.send({ type: "ready", runtimes: ["codex", "pi"], runningAgents: [] });
    await eventually(() => app.hub.snapshot().computers.find((computer) => computer.id === config.machineId)?.ready);

    const created = await request(base, "/api/agents", {
      method: "POST",
      body: {
        name: "reviewer",
        computerId: config.machineId,
        runtime: "pi",
        model: "deepseek-v4-flash-0731",
        description: "负责在线启动配置验证。",
        startImmediately: true,
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.startResult.sent, 1);
    assert.equal(created.body.agent.started, false);
    assert.equal(created.body.agent.lifecycleState, "starting");
    const agentId = created.body.agent.id;
    const start = await eventually(() => daemon.frames.find((frame) =>
      frame.type === "agent:start" && frame.agentId === agentId));
    assert.equal(start.config.runtime, "pi");
    assert.equal(start.config.model, "deepseek-v4-flash-0731");
    assert.equal(start.config.description, "负责在线启动配置验证。");
    assert.equal(start.config.agentCredentialKey, app.db.prepare(
      "SELECT credential_key FROM member WHERE id=?",
    ).get(agentId).credential_key);
    daemon.send({ type: "agent:status", agentId, status: "active", launchId: start.launchId });
    await eventually(() => app.hub.snapshot().agents.find((agent) => agent.id === agentId)?.started === true);

    const stopping = request(base, `/api/agents/${agentId}/stop`, { method: "POST", body: {} });
    await eventually(() => daemon.frames.find((frame) => frame.type === "agent:stop" && frame.agentId === agentId));
    daemon.send({ type: "agent:status", agentId, status: "inactive", launchId: start.launchId });
    const stopped = await stopping;
    assert.equal(stopped.body.sent, true);
    assert.equal(stopped.body.agent.started, false);
    assert.equal(stopped.body.agent.status, "inactive");

    const restarting = request(base, `/api/agents/${agentId}/start`, { method: "POST", body: {} });
    const restartedLaunch = await eventually(() => daemon.frames.find((frame) =>
      frame.type === "agent:start" && frame.agentId === agentId && frame.launchId !== start.launchId));
    daemon.send({ type: "agent:status", agentId, status: "active", launchId: restartedLaunch.launchId });
    const restarted = await restarting;
    assert.equal(restarted.body.sent, true);
    assert.equal(restarted.body.agent.started, true);

    const defaultAgent = await request(base, "/api/agents");
    const defaultAgentId = defaultAgent.body.agents.find((agent) => agent.model === "default").id;
    const defaultStarting = request(base, `/api/agents/${defaultAgentId}/start`, { method: "POST", body: {} });
    const inheritedDefault = await eventually(() => daemon.frames.find((frame) =>
      frame.type === "agent:start" && frame.agentId === defaultAgentId));
    assert.equal(Object.hasOwn(inheritedDefault.config, "model"), false);
    daemon.send({ type: "agent:status", agentId: defaultAgentId, status: "active", launchId: inheritedDefault.launchId });
    await defaultStarting;

    await daemon.close();
    await eventually(() => app.hub.snapshot().agents.find((agent) => agent.id === agentId)?.started === false);
    const offlineStop = await request(base, `/api/agents/${agentId}/stop`, { method: "POST", body: {} });
    assert.equal(offlineStop.body.sent, false);
    assert.equal(offlineStop.body.agent.started, false);
  } finally {
    await daemon.close();
  }
});

test("channel and agent resources support editing and soft deletion while #ALL stays protected", async (t) => {
  const { app, base } = await setup(t);
  const agentResponse = await request(base, "/api/agents", {
    method: "POST",
    body: {
      name: "editor",
      displayName: "旧展示名",
      description: "初始职责",
      computerId: config.machineId,
      runtime: "pi",
      model: "deepseek",
    },
  });
  const agent = agentResponse.body.agent;
  const created = await request(base, "/api/channels", {
    method: "POST",
    body: { name: "测试2群", description: "第一行\n第二行", agentIds: [agent.id] },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.channel.description, "第一行\n第二行");
  const channelId = created.body.channel.id;

  const channels = await request(base, "/api/channels");
  const all = channels.body.channels.find((channel) => channel.system);
  assert.equal(all.name, "ALL");
  assert.equal(all.target, "#ALL");
  assert.equal(all.editable, false);
  assert.equal(all.deletable, false);
  for (const [method, path, body] of [
    ["PATCH", `/api/channels/${all.id}`, { name: "new-name" }],
    ["DELETE", `/api/channels/${all.id}`, undefined],
    ["POST", `/api/channels/${all.id}/members`, { agentId: agent.id }],
    ["DELETE", `/api/channels/${all.id}/members/${agent.id}`, undefined],
  ]) {
    const protectedResult = await request(base, path, { method, body });
    assert.equal(protectedResult.status, 400);
  }

  const updatedChannel = await request(base, `/api/channels/${channelId}`, {
    method: "PATCH",
    body: { name: "新测试2群", description: "更新后的群描述", agentIds: [] },
  });
  assert.equal(updatedChannel.status, 200);
  assert.equal(updatedChannel.body.channel.name, "新测试2群");
  assert.equal(updatedChannel.body.channel.description, "更新后的群描述");
  assert.deepEqual(updatedChannel.body.agents, []);

  const updatedAgent = await request(base, `/api/agents/${agent.id}`, {
    method: "PATCH",
    body: {
      name: "editor",
      displayName: "陈诚的 Agent",
      description: "负责需求分析。\n输出实现方案。",
      model: "anthropic/claude-sonnet-4",
    },
  });
  assert.equal(updatedAgent.status, 200);
  assert.equal(updatedAgent.body.agent.name, "editor");
  assert.equal(updatedAgent.body.agent.displayName, "陈诚的 Agent");
  assert.equal(updatedAgent.body.agent.description, "负责需求分析。\n输出实现方案。");
  assert.equal(updatedAgent.body.agent.model, "anthropic/claude-sonnet-4");
  assert.equal(updatedAgent.body.restartRequired, false);

  const deletedAgent = await request(base, `/api/agents/${agent.id}`, { method: "DELETE" });
  assert.equal(deletedAgent.status, 200);
  assert.equal(deletedAgent.body.deleted, true);
  assert.ok(app.db.prepare("SELECT deleted_at FROM member WHERE id=?").get(agent.id).deleted_at);
  assert.equal(app.db.prepare(
    "SELECT 1 FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
  ).get(all.id, agent.id), undefined);

  const deletedChannel = await request(base, `/api/channels/${channelId}`, { method: "DELETE" });
  assert.equal(deletedChannel.status, 200);
  assert.ok(app.db.prepare("SELECT archived_at FROM channel WHERE id=?").get(channelId).archived_at);
  const remaining = await request(base, "/api/channels");
  assert.equal(remaining.body.channels.some((channel) => channel.id === channelId), false);
});

test("runtime model detection relays daemon results and reports offline and timeout outcomes", async (t) => {
  const offline = await setup(t, { modelDetectionTimeoutMs: 40 });
  const offlineResult = await request(
    offline.base,
    `/api/computers/${config.machineId}/runtimes/pi/models`,
  );
  assert.equal(offlineResult.body.outcome.kind, "error");
  assert.equal(offlineResult.body.error, "machine_offline");

  const daemon = await connectDaemonSocket(offline.app, config.computerApiKey);
  try {
    await eventually(() => daemon.frames.find((frame) => frame.type === "machine:context"));
    daemon.send({ type: "ready", runtimes: ["codex", "pi"], runningAgents: [] });
    await eventually(() => offline.app.hub.snapshot().computers.find((computer) => computer.id === config.machineId)?.ready);
    const pending = request(offline.base, `/api/computers/${config.machineId}/runtimes/pi/models`);
    const detect = await eventually(() => daemon.frames.find((frame) => frame.type === "machine:runtime_models:detect"));
    assert.equal(detect.runtime, "pi");
    daemon.send({
      type: "machine:runtime_models:result",
      requestId: detect.requestId,
      outcome: {
        kind: "live",
        value: {
          models: [
            { id: "anthropic/claude-sonnet-4", label: "Claude Sonnet 4", verified: "launchable" },
            { id: "openai/gpt-5", default: true },
          ],
          default: "openai/gpt-5",
        },
      },
    });
    const live = await pending;
    assert.equal(live.status, 200);
    assert.equal(live.body.outcome.kind, "live");
    assert.equal(live.body.default, "openai/gpt-5");
    assert.deepEqual(live.body.models.map((model) => model.id), ["anthropic/claude-sonnet-4", "openai/gpt-5"]);
    assert.equal(live.body.models[0].verified, "launchable");

    const timeout = await request(offline.base, `/api/computers/${config.machineId}/runtimes/pi/models`);
    assert.equal(timeout.body.outcome.kind, "error");
    assert.equal(timeout.body.error, "model_detection_timeout");
  } finally {
    await daemon.close();
  }
});

test("agent runtime context uses its assigned machine metadata", async (t) => {
  const { app, base } = await setup(t);
  const { computer } = attachComputer(app.db, "remote-machine");
  app.db.prepare("UPDATE computer SET hostname=?,os=?,daemon_version=? WHERE id=?")
    .run("remote-host", "remote-os", "2.0.0", computer.id);
  const agent = upsertMember(app.db, {
    kind: "agent",
    name: "remote-agent",
    runtime: "codex",
    model: "default",
    computerId: computer.id,
    credentialKey: "sk_agent_remote_context",
  });
  const response = await request(base, "/internal/agent-api/server", { agent });
  assert.equal(response.status, 200);
  assert.equal(response.body.runtimeContext.machineId, computer.id);
  assert.equal(response.body.runtimeContext.machineName, "remote-machine");
  assert.equal(response.body.runtimeContext.machineHostname, "remote-host");
  assert.equal(response.body.runtimeContext.machineOs, "remote-os");
  assert.equal(response.body.runtimeContext.daemonVersion, "2.0.0");
});
