// FAM-1 适配器单测：mock client 注入，不打真实 FAM 网络。
// 覆盖：文本协议解析/渲染、SSE client 解析、首轮 addendum 与 context 续聊、
// busy 退避与耗尽、expired 重建、FAILED/401/重试耗尽、stop 冻结与重启冲刷、
// 崩溃恢复（同 DB 新 runner）、断流标 failed 不阻塞队列。
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { addChannelMember, createThread, ensureDm, ensureGeneral } from "../src/channels.js";
import { config } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import {
  FamApiError,
  createFamClient,
  createFamRunner,
  credentialIdFromJwt,
  envFromBaseUrl,
} from "../src/famAgent.js";
import { applyReminderDirectives, buildFamAddendum, parseFamReply, renderFamMessage } from "../src/famProtocol.js";
import { uuid } from "../src/ids.js";
import { appendMessage } from "../src/messages.js";
import { getMemberByName, mintAgentToken, seedMembers, upsertMember } from "../src/members.js";
import { saveCloudCredential } from "../src/cloudCredentials.js";
import { createReminder } from "../src/reminders.js";
import { fireReminder } from "../src/reminderScheduler.js";

const FAKE_JWT = `header.${Buffer.from(JSON.stringify({ credential_id: 42 })).toString("base64url")}.sig`;

function fakeJwt(credentialId) {
  return `h.${Buffer.from(JSON.stringify({ credential_id: credentialId })).toString("base64url")}.s`;
}

function famConfig(overrides = {}) {
  return {
    baseUrl: "https://fam.example.com",
    jwt: FAKE_JWT,
    userId: "1001",
    agentCode: "cc_test",
    requestTimeoutMs: 1000,
    sseReadTimeoutMs: 1000,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    maxBusyRetries: 3,
    maxSendRetries: 2,
    ...overrides,
  };
}

async function until(predicate, label = "condition", timeoutMs = 3000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await delay(5);
  }
}

// script 元素：结果对象或 (args, callIndex) => 结果/抛错/自定义 Promise。
// 超出脚本长度后重复最后一步。
function mockClient(script) {
  const calls = [];
  return {
    calls,
    async agentCard(agentCode) {
      return { name: agentCode };
    },
    async streamMessage(args) {
      calls.push(args);
      const step = script[Math.min(calls.length - 1, script.length - 1)];
      return typeof step === "function" ? step(args, calls.length) : step;
    },
  };
}

function completed(text, { taskId = "task-1", contextId = "ctx-1" } = {}) {
  return (args) => {
    args.onEvent({ task: { id: taskId, contextId } });
    args.onEvent({ statusUpdate: { taskId, contextId, status: { state: "TASK_STATE_WORKING" } } });
    return { state: "COMPLETED", taskId, contextId, text, rpcError: null };
  };
}

function busy(taskId = "task-busy") {
  return {
    state: "ERROR",
    taskId: null,
    contextId: null,
    text: "",
    rpcError: { code: -32602, message: `Context is busy; running task ${taskId}` },
  };
}

function setup(t, { script = [completed("ok")], configOverrides = {}, client } = {}) {
  const db = openDatabase({ path: ":memory:" });
  t.after(() => db.close());
  seedMembers(db);
  const general = ensureGeneral(db);
  const human = getMemberByName(db, "chencheng");
  const agent = upsertMember(db, {
    kind: "agent",
    name: "famtest",
    credentialKey: mintAgentToken(7),
    computerId: config.famComputerId,
  });
  addChannelMember(db, general.id, agent.id);
  const frames = [];
  const fanoutCalls = [];
  const respondedCalls = [];
  const readCalls = [];
  const order = [];
  const mock = client || mockClient(script);
  const runner = createFamRunner({
    db,
    publicUrl: "http://localhost:0",
    famConfig: famConfig(configOverrides),
    ...configOverrides,
    client: mock,
    receiveFrame: (frame) => frames.push(frame),
    replay: () => {},
    fanout: async (message) => { fanoutCalls.push(message); return {}; },
    noteSend: () => {},
    consumeResponded: (agentId, channelId, createdAt) => { respondedCalls.push({ agentId, channelId, createdAt }); order.push("responded"); },
    // 模拟 hub.consumeRead：记录调用并真正 drain inbox，便于断言“受理即消费”。
    consumeRead: (agentId, messageIds) => {
      readCalls.push({ agentId, messageIds });
      order.push("read");
      for (const messageId of messageIds || []) {
        db.prepare(
          "UPDATE delivery SET inbox_state='drained',updated_at=? WHERE agent_id=? AND message_id=? AND inbox_state='pending'",
        ).run(new Date().toISOString(), agentId, messageId);
      }
    },
  });
  t.after(() => runner.close());
  return { db, general, human, agent, frames, fanoutCalls, respondedCalls, readCalls, order, mock, runner };
}

function start(runner, agent, { model = "cc_test", launchId = "launch-1" } = {}) {
  const sent = runner.send(agent.id, {
    type: "agent:start", agentId: agent.id, launchId, config: { model },
  }, agent);
  assert.equal(sent, 1);
  return until(() => runner.isStarted(agent.id), "agent started");
}

let deliverySeq = 0;
function deliver(ctx, content, { channel } = {}) {
  const target = channel || ctx.general;
  const { message } = appendMessage(ctx.db, {
    channelId: target.id,
    senderId: ctx.human.id,
    senderType: "human",
    content,
  });
  deliverySeq += 1;
  const deliveryId = uuid();
  const timestamp = new Date().toISOString();
  ctx.db.prepare(
    `INSERT INTO delivery (id,message_id,agent_id,seq,state,inbox_state,attempts,created_at,updated_at)
     VALUES (?,?,?,?, 'delivered','pending',1,?,?)`,
  ).run(deliveryId, message.id, ctx.agent.id, deliverySeq, timestamp, timestamp);
  const view = {
    seq: deliverySeq,
    message_id: message.id,
    timestamp,
    sender_type: "human",
    sender_name: ctx.human.name,
    sender_description: null,
    channel_type: "channel",
    channel_name: target.name,
    content,
    attachments: [],
  };
  const sent = ctx.runner.send(ctx.agent.id, {
    type: "agent:deliver", agentId: ctx.agent.id, seq: deliverySeq, deliveryId, message: view,
  }, ctx.agent);
  assert.equal(sent, 1);
  return { deliveryId, message, view };
}

function deliveryRow(db, deliveryId) {
  return db.prepare("SELECT * FROM delivery WHERE id=?").get(deliveryId);
}

function agentMessages(db, agentId) {
  return db.prepare("SELECT * FROM message WHERE sender_id=? ORDER BY seq,id").all(agentId);
}

// ---- 协议解析 / 渲染 ----

test("parseFamReply extracts blocks and remainder; malformed blocks fall back", () => {
  const single = parseFamReply("前言\n[target=#ALL]\n评审结论\n[/target]\n后记");
  assert.deepEqual(single.blocks, [{ target: "#ALL", content: "评审结论" }]);
  assert.equal(single.remainder, "前言\n\n后记");

  const multi = parseFamReply("[target=#ALL]a[/target][target=dm:@coder]b[/target]");
  assert.deepEqual(multi.blocks.map((block) => block.target), ["#ALL", "dm:@coder"]);
  assert.equal(multi.remainder, "");

  const unclosed = parseFamReply("[target=#ALL]没有闭合");
  assert.deepEqual(unclosed.blocks, []);
  assert.equal(unclosed.remainder, "[target=#ALL]没有闭合");

  const plain = parseFamReply("就是普通回复");
  assert.deepEqual(plain.blocks, []);
  assert.equal(plain.remainder, "就是普通回复");
});

test("renderFamMessage keeps the daemon header contract and notes attachments", () => {
  const text = renderFamMessage({
    message_id: "0123456789abcdef",
    timestamp: "2026-11-13T08:00:00.000Z",
    sender_type: "human",
    sender_name: "chencheng",
    sender_description: "陈成",
    channel_type: "channel",
    channel_name: "ALL",
    content: "请评审方案",
    attachments: [{ filename: "spec.md" }],
  });
  assert.match(text, /\[target=#ALL msg=01234567 time=.+ type=human\] @chencheng — 陈成: 请评审方案/);
  assert.match(text, /spec\.md/);
  assert.match(text, /不支持附件/);
  assert.match(buildFamAddendum({ displayName: "famtest" }), /famtest/);
  // 容器开关分支：带沙箱声明执行能力与轮间回收边界；默认仍为顾问角色。
  const sandboxAddendum = buildFamAddendum({ displayName: "famtest", useSandbox: true });
  assert.match(sandboxAddendum, /沙箱容器/);
  assert.match(sandboxAddendum, /轮间回收/);
  assert.match(buildFamAddendum({ displayName: "famtest" }), /顾问/);
  const sandboxText = renderFamMessage({
    message_id: "0123456789abcdef",
    timestamp: "2026-11-13T08:00:00.000Z",
    sender_type: "human",
    sender_name: "chencheng",
    channel_type: "channel",
    channel_name: "ALL",
    content: "请评审方案",
    attachments: [{ filename: "spec.md" }],
  }, { useSandbox: true });
  assert.match(sandboxText, /沙箱内也拿不到/);
});

test("credential and env isolation helpers", () => {
  assert.equal(credentialIdFromJwt(fakeJwt(41)), "41");
  assert.equal(credentialIdFromJwt("not-a-jwt"), "unknown");
  assert.equal(envFromBaseUrl("https://fam.daily.taobao.net"), "daily");
  assert.equal(envFromBaseUrl("https://fin-agent-management.alibaba-inc.com"), "prod");
});

// ---- SSE client（mock fetch） ----

test("fam client parses SSE events, strips TASK_STATE_ and applies append rules", async () => {
  const events = [
    { result: { task: { id: "t1", contextId: "c1" } } },
    { result: { statusUpdate: { taskId: "t1", contextId: "c1", status: { state: "TASK_STATE_WORKING" } } } },
    { result: { artifactUpdate: { taskId: "t1", contextId: "c1", append: false, artifact: { parts: [{ text: "Hello" }] } } } },
    { result: { artifactUpdate: { append: true, artifact: { parts: [{ text: " world" }] } } } },
    { result: { artifactUpdate: { append: false, artifact: { parts: [{ text: "重置" }] } } } },
    { result: { artifactUpdate: { append: true, artifact: { parts: [{ text: "追加" }] } } } },
    { result: { statusUpdate: { status: { state: "TASK_STATE_COMPLETED" } } } },
  ];
  const sse = events.map((event) => `data: ${JSON.stringify(event)}`).join("\n\n") + "\n\n";
  let captured = null;
  const client = createFamClient({
    ...famConfig(),
    fetchImpl: async (url, options) => {
      captured = { url, options };
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  const seen = [];
  const result = await client.streamMessage({ agentCode: "cc_test", text: "hi", onEvent: (event) => seen.push(event) });
  assert.equal(result.state, "COMPLETED");
  assert.equal(result.taskId, "t1");
  assert.equal(result.contextId, "c1");
  assert.equal(result.text, "重置追加");
  assert.equal(result.rpcError, null);
  assert.equal(seen.length, events.length);
  assert.equal(captured.url, "https://fam.example.com/a2a/agents/cc_test");
  const body = JSON.parse(captured.options.body);
  assert.equal(body.method, "SendStreamingMessage");
  assert.equal(body.params.message.contextId, undefined);
  assert.equal(captured.options.headers.Authorization, `Bearer ${FAKE_JWT}`);
  assert.equal(captured.options.headers["X-FAM-User-Id"], "1001");
  assert.equal(captured.options.headers["X-FAM-Use-Sandbox"], undefined);
});

test("fam client sends X-FAM-Use-Sandbox only when sandbox mode enabled", async () => {
  const sse = `data: ${JSON.stringify({ result: { statusUpdate: { status: { state: "TASK_STATE_COMPLETED" } } } })}\n\n`;
  const captureHeaders = async (useSandbox) => {
    let captured = null;
    const client = createFamClient({
      ...famConfig(),
      useSandbox,
      fetchImpl: async (url, options) => {
        captured = options;
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });
    await client.streamMessage({ agentCode: "cc_test", text: "hi" });
    return captured.headers;
  };
  assert.equal((await captureHeaders(true))["X-FAM-Use-Sandbox"], "true");
  assert.equal((await captureHeaders(false))["X-FAM-Use-Sandbox"], undefined);
});

test("fam client returns rpcError for JSON busy rejection and throws on 401", async () => {
  const busyClient = createFamClient({
    ...famConfig(),
    fetchImpl: async () => new Response(
      JSON.stringify({ jsonrpc: "2.0", error: { code: -32602, message: "Context is busy; running task t9" } }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  });
  const result = await busyClient.streamMessage({ agentCode: "cc_test", text: "hi", contextId: "c1" });
  assert.equal(result.rpcError.code, -32602);
  assert.match(result.rpcError.message, /busy/);

  const authClient = createFamClient({
    ...famConfig(),
    fetchImpl: async () => new Response("denied", { status: 401 }),
  });
  await assert.rejects(
    () => authClient.streamMessage({ agentCode: "cc_test", text: "hi" }),
    (error) => error instanceof FamApiError && error.status === 401,
  );
});

test("fam client preserves received text when SSE stream breaks", async () => {
  const encoder = new TextEncoder();
  const events = [
    { result: { task: { id: "t1", contextId: "c1" } } },
    { result: { artifactUpdate: { taskId: "t1", contextId: "c1", append: false, artifact: { parts: [{ text: "已收到的正文" }] } } } },
  ];
  const stream = new ReadableStream({
    pull(controller) {
      if (!stream.sent) {
        stream.sent = true;
        controller.enqueue(encoder.encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")));
        return;
      }
      controller.error(new Error("connection reset"));
    },
  });
  const client = createFamClient({
    ...famConfig(),
    fetchImpl: async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  await assert.rejects(
    () => client.streamMessage({ agentCode: "cc_test", text: "hi" }),
    (error) => {
      assert.equal(error.code, "fam_sse_interrupted");
      assert.equal(error.body.taskId, "t1");
      assert.equal(error.body.text, "已收到的正文");
      return true;
    },
  );
});

// ---- runner：首轮 / 续聊 / 代发 ----

test("first turn injects addendum, ack on task event, reply falls back to source, context续聊", async (t) => {
  const ctx = setup(t, { script: [completed("你好，收到"), completed("第二轮回复", { taskId: "task-2" })] });
  await start(ctx.runner, ctx.agent);
  assert.ok(ctx.frames.some((frame) => frame.type === "agent:status" && frame.status === "active"));

  const first = deliver(ctx, "第一条");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "first reply");
  assert.equal(ctx.mock.calls.length, 1);
  assert.match(ctx.mock.calls[0].text, /Agora 群聊接入约定/);
  assert.match(ctx.mock.calls[0].text, /第一条/);
  assert.equal(ctx.mock.calls[0].contextId, null);
  assert.ok(ctx.frames.some((frame) => frame.type === "agent:deliver:ack" && frame.deliveryId === first.deliveryId));
  assert.equal(ctx.fanoutCalls.length, 1);
  assert.equal(ctx.respondedCalls.length, 1);
  assert.equal(agentMessages(ctx.db, ctx.agent.id)[0].content, "你好，收到");

  deliver(ctx, "第二条");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 2, "second reply");
  assert.equal(ctx.mock.calls.length, 2);
  assert.equal(ctx.mock.calls[1].contextId, "ctx-1");
  assert.doesNotMatch(ctx.mock.calls[1].text, /Agora 群聊接入约定/);
  const scope = ctx.runner.stateView(ctx.agent.id).scopes[0];
  assert.equal(scope.contextId, "ctx-1");
  assert.equal(scope.queued, 0);
});

test("roster with capabilities injected on first turn, refreshed on change, skipped when unchanged", async (t) => {
  const ctx = setup(t, { script: [completed("one"), completed("two"), completed("three")] });
  const peer = upsertMember(ctx.db, {
    kind: "agent",
    name: "fam_niannian",
    credentialKey: mintAgentToken(8),
    computerId: config.famComputerId,
  });
  addChannelMember(ctx.db, ctx.general.id, peer.id);
  ctx.db.prepare("UPDATE member SET display_name=?, description=? WHERE id=?")
    .run("fam念念", "保险产品对比、保障与核保规则解答", peer.id);
  ctx.db.prepare("UPDATE member SET display_name=?, description=? WHERE id=?")
    .run("fam测试", "通用测试与执行", ctx.agent.id);
  await start(ctx.runner, getMemberByName(ctx.db, "famtest"));

  deliver(ctx, "第一条");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "first reply");
  const firstText = ctx.mock.calls[0].text;
  assert.match(firstText, /Agora 群聊接入约定/);
  assert.match(firstText, /【本频道成员】/);
  assert.match(firstText, /@fam念念（账号 fam_niannian）：保险产品对比、保障与核保规则解答/);
  assert.match(firstText, /@fam测试（账号 famtest，是你自己）：通用测试与执行/);
  assert.match(firstText, new RegExp(`人类成员：${ctx.human.display_name || ctx.human.name}`));
  assert.match(firstText, /照抄/);

  // 名册未变：续轮不重复注入，省 token。
  deliver(ctx, "第二条");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 2, "second reply");
  assert.doesNotMatch(ctx.mock.calls[1].text, /【本频道成员】/);

  // 成员能力描述变化：下一轮自动补注最新名册，但不重发 addendum。
  ctx.db.prepare("UPDATE member SET description=? WHERE id=?").run("保险专家：产品对比、理赔流程", peer.id);
  deliver(ctx, "第三条");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 3, "third reply");
  assert.match(ctx.mock.calls[2].text, /【本频道成员】/);
  assert.match(ctx.mock.calls[2].text, /保险专家：产品对比、理赔流程/);
  assert.doesNotMatch(ctx.mock.calls[2].text, /Agora 群聊接入约定/);
});

test("FAM submit consumes inbox on accept (push model read-on-accept), before any reply", async (t) => {
  const ctx = setup(t, { script: [completed("收到")] });
  await start(ctx.runner, ctx.agent);
  const item = deliver(ctx, "你的a1登陆账号");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "reply");
  // 推送模型：服务端受理即已读，consumeRead 先于回复结算，inbox 不再挂 pending。
  assert.equal(ctx.readCalls.length, 1);
  assert.deepEqual(ctx.readCalls[0].messageIds, [item.message.id]);
  assert.equal(ctx.order[0], "read");
  assert.equal(deliveryRow(ctx.db, item.deliveryId).inbox_state, "drained");
});

test("protocol blocks route to targets; invalid target falls back to source with warning", async (t) => {
  const reply = "说明文字\n[target=#ALL]\n给频道\n[/target]\n[target=#不存在]\n给非法目标\n[/target]";
  const ctx = setup(t, { script: [completed(reply)] });
  await start(ctx.runner, ctx.agent);
  deliver(ctx, "请定向发送");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 3, "three sends");
  const contents = agentMessages(ctx.db, ctx.agent.id).map((message) => message.content);
  assert.deepEqual(contents, ["给频道", "给非法目标", "说明文字"]);
  assert.ok(ctx.frames.some((frame) => frame.detailKind === "computer_operation_failed"
    && String(frame.detail).includes("target invalid")));
});

// ---- runner：busy / expired / 失败分支 ----

test("busy rejection backs off and retries; busyTaskId tracked then cleared", async (t) => {
  const ctx = setup(t, { script: [busy("t-9"), busy("t-9"), completed("忙完了")] });
  await start(ctx.runner, ctx.agent);
  const item = deliver(ctx, "排队消息");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "reply after busy");
  assert.equal(ctx.mock.calls.length, 3);
  assert.equal(agentMessages(ctx.db, ctx.agent.id)[0].content, "忙完了");
  assert.notEqual(deliveryRow(ctx.db, item.deliveryId).state, "failed");
  const scope = ctx.runner.stateView(ctx.agent.id).scopes[0];
  assert.equal(scope.busyTaskId, null);
  assert.equal(scope.retries, 0);
});

test("busy retries exhausted marks delivery failed and keeps queue moving", async (t) => {
  const ctx = setup(t, { configOverrides: { maxBusyRetries: 1 }, script: [busy(), busy(), completed("下一条")] });
  await start(ctx.runner, ctx.agent);
  const first = deliver(ctx, "会失败");
  const second = deliver(ctx, "会成功");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "second reply");
  const row = deliveryRow(ctx.db, first.deliveryId);
  assert.equal(row.state, "failed");
  assert.match(row.last_error, /fam_busy_retries_exhausted/);
  assert.notEqual(deliveryRow(ctx.db, second.deliveryId).state, "failed");
});

test("expired context is rebuilt: contextId cleared and addendum re-injected", async (t) => {
  const expired = {
    state: "ERROR", taskId: null, contextId: null, text: "",
    rpcError: { code: -32602, message: "Context not found or expired" },
  };
  const ctx = setup(t, { script: [completed("首轮"), expired, completed("重建后", { contextId: "ctx-2" })] });
  await start(ctx.runner, ctx.agent);
  deliver(ctx, "第一条");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "first reply");
  deliver(ctx, "第二条");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 2, "rebuilt reply");
  assert.equal(ctx.mock.calls.length, 3);
  assert.equal(ctx.mock.calls[1].contextId, "ctx-1");
  assert.equal(ctx.mock.calls[2].contextId, null);
  assert.match(ctx.mock.calls[2].text, /Agora 群聊接入约定/);
  assert.equal(ctx.runner.stateView(ctx.agent.id).scopes[0].contextId, "ctx-2");
});

test("FAILED terminal state marks delivery failed and flushes the next item", async (t) => {
  const failed = { state: "FAILED", taskId: "t-bad", contextId: "ctx-1", text: "", rpcError: null };
  const ctx = setup(t, { script: [failed, completed("继续")] });
  await start(ctx.runner, ctx.agent);
  const first = deliver(ctx, "会失败");
  const second = deliver(ctx, "会成功");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "next reply");
  const row = deliveryRow(ctx.db, first.deliveryId);
  assert.equal(row.state, "failed");
  assert.match(row.last_error, /fam_task_failed task=t-bad/);
  assert.notEqual(deliveryRow(ctx.db, second.deliveryId).state, "failed");
});

test("401/403 fails immediately without retry", async (t) => {
  const ctx = setup(t, {
    script: [() => { throw new FamApiError("denied", { status: 403 }); }],
  });
  await start(ctx.runner, ctx.agent);
  const item = deliver(ctx, "凭证失效");
  await until(() => deliveryRow(ctx.db, item.deliveryId).state === "failed", "auth failed");
  assert.equal(ctx.mock.calls.length, 1);
  assert.match(deliveryRow(ctx.db, item.deliveryId).last_error, /fam_auth_failed/);
});

test("generic send errors retry up to maxSendRetries then fail", async (t) => {
  const ctx = setup(t, {
    configOverrides: { maxSendRetries: 2 },
    script: [() => { throw new FamApiError("boom", { code: "fam_unreachable" }); }],
  });
  await start(ctx.runner, ctx.agent);
  const item = deliver(ctx, "网络故障");
  await until(() => deliveryRow(ctx.db, item.deliveryId).state === "failed", "send failed");
  assert.equal(ctx.mock.calls.length, 3); // 首次 + 2 次重试
});

test("5xx gateway errors ride long backoff and recover without dropping the message", async (t) => {
  const ctx = setup(t, {
    configOverrides: { gatewayRetryDelaysMs: [10, 20] },
    script: [
      () => { throw new FamApiError("fam HTTP 502: Bad Gateway", { status: 502 }); },
      () => { throw new FamApiError("fam HTTP 503: Service Unavailable", { status: 503 }); },
      completed("抖动后恢复"),
    ],
  });
  await start(ctx.runner, ctx.agent);
  const item = deliver(ctx, "平台抖动");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "reply after gateway flaps");
  assert.equal(ctx.mock.calls.length, 3);
  assert.equal(agentMessages(ctx.db, ctx.agent.id)[0].content, "抖动后恢复");
  assert.notEqual(deliveryRow(ctx.db, item.deliveryId).state, "failed");
  assert.equal(ctx.runner.stateView(ctx.agent.id).scopes[0].gwRetries, 0);
});

test("5xx exhausts gateway retries then fails and keeps the queue moving", async (t) => {
  const ctx = setup(t, {
    configOverrides: { gatewayRetryDelaysMs: [10] },
    script: [
      () => { throw new FamApiError("fam HTTP 502: Bad Gateway", { status: 502 }); },
      () => { throw new FamApiError("fam HTTP 502: Bad Gateway", { status: 502 }); },
      completed("下一条"),
    ],
  });
  await start(ctx.runner, ctx.agent);
  const first = deliver(ctx, "持续故障");
  const second = deliver(ctx, "会成功");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "next reply");
  const row = deliveryRow(ctx.db, first.deliveryId);
  assert.equal(row.state, "failed");
  assert.match(row.last_error, /fam_gateway_retries_exhausted/);
  assert.equal(ctx.mock.calls.length, 3); // 首次 + 1 次网关重试 + 下一条
  assert.notEqual(deliveryRow(ctx.db, second.deliveryId).state, "failed");
});

test("terminal delivery failure posts a visible system notice in the channel", async (t) => {
  const ctx = setup(t, {
    configOverrides: { gatewayRetryDelaysMs: [10] },
    script: [
      () => { throw new FamApiError("fam HTTP 502: Bad Gateway", { status: 502 }); },
    ],
  });
  await start(ctx.runner, ctx.agent);
  const item = deliver(ctx, "持续故障");
  await until(() => deliveryRow(ctx.db, item.deliveryId).state === "failed", "delivery failed");
  const notices = ctx.db.prepare(
    "SELECT * FROM message WHERE channel_id=? AND sender_type='system'",
  ).all(ctx.general.id);
  assert.equal(notices.length, 1);
  assert.match(notices[0].content, /未能送达/);
  assert.match(notices[0].content, /网关持续不可用/);
  assert.equal(ctx.fanoutCalls.length, 1); // 提示经 fanout 广播到前端
  assert.equal(agentMessages(ctx.db, ctx.agent.id).length, 0); // 不冒充 agent 发言
});

test("SSE interruption fails the item with taskId and does not block the queue", async (t) => {
  const ctx = setup(t, {
    script: [
      () => { throw new FamApiError("stream broke", { code: "fam_sse_interrupted", body: { taskId: "t-x" } }); },
      completed("断流后继续"),
    ],
  });
  await start(ctx.runner, ctx.agent);
  const first = deliver(ctx, "断流");
  const second = deliver(ctx, "后续");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "reply after interruption");
  const row = deliveryRow(ctx.db, first.deliveryId);
  assert.equal(row.state, "failed");
  assert.match(row.last_error, /fam_sse_interrupted task=t-x/);
  assert.notEqual(deliveryRow(ctx.db, second.deliveryId).state, "failed");
});

test("SSE interruption with received text salvages the reply instead of failing", async (t) => {
  const ctx = setup(t, {
    script: [
      () => { throw new FamApiError("stream broke", { code: "fam_sse_interrupted", body: { taskId: "t-s", text: "断流前已收到的正文" } }); },
      completed("后续正常"),
    ],
  });
  await start(ctx.runner, ctx.agent);
  const first = deliver(ctx, "断流但有正文");
  const second = deliver(ctx, "后续");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 2, "salvaged + next reply");
  assert.equal(agentMessages(ctx.db, ctx.agent.id)[0].content, "断流前已收到的正文");
  assert.notEqual(deliveryRow(ctx.db, first.deliveryId).state, "failed");
  const notices = ctx.db.prepare(
    "SELECT * FROM message WHERE channel_id=? AND sender_type='system'",
  ).all(ctx.general.id);
  assert.equal(notices.length, 0); // 不报“未能送达”
  assert.notEqual(deliveryRow(ctx.db, second.deliveryId).state, "failed");
});

test("stream ends without terminal state but with text salvages the reply", async (t) => {
  const ctx = setup(t, {
    script: [
      (args) => {
        args.onEvent({ task: { id: "t-w", contextId: "ctx-1" } });
        return { state: "WORKING", taskId: "t-w", contextId: "ctx-1", text: "无终态但已产出", rpcError: null };
      },
      completed("后续正常"),
    ],
  });
  await start(ctx.runner, ctx.agent);
  const first = deliver(ctx, "无终态");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "salvaged reply");
  assert.equal(agentMessages(ctx.db, ctx.agent.id)[0].content, "无终态但已产出");
  assert.notEqual(deliveryRow(ctx.db, first.deliveryId).state, "failed");
  const notices = ctx.db.prepare(
    "SELECT * FROM message WHERE channel_id=? AND sender_type='system'",
  ).all(ctx.general.id);
  assert.equal(notices.length, 0);
});

// ---- runner：stop 冻结 / 重启冲刷 / 崩溃恢复 ----

test("stop freezes the queue, drops late terminal reply, restart re-flushes frozen items", async (t) => {
  let resolveFirst;
  const gate = new Promise((resolve) => { resolveFirst = resolve; });
  const ctx = setup(t, {
    script: [
      (args) => gate.then(() => completed("stop后迟到的回复")(args)),
      completed("重启后的回复", { taskId: "task-2" }),
    ],
  });
  await start(ctx.runner, ctx.agent);
  deliver(ctx, "在途");
  await until(() => ctx.runner.stateView(ctx.agent.id).scopes[0]?.inflight, "inflight");
  deliver(ctx, "排队");
  await until(() => ctx.runner.stateView(ctx.agent.id).scopes[0].queued === 2, "two queued");

  ctx.runner.send(ctx.agent.id, { type: "agent:stop", agentId: ctx.agent.id }, ctx.agent);
  await until(() => !ctx.runner.isStarted(ctx.agent.id), "stopped");
  resolveFirst();
  // stop 不换代：在途终态仍会出队（消费 d1）但因 stopping 不代发；
  // 真正排队的 d2 冻结保留，等重启冲刷。
  await until(() => {
    const row = ctx.db.prepare("SELECT queue_json FROM fam_context_map WHERE agent_id=?").get(ctx.agent.id);
    return row && JSON.parse(row.queue_json).length === 1;
  }, "in-flight consumed, d2 frozen");
  assert.equal(agentMessages(ctx.db, ctx.agent.id).length, 0);

  await start(ctx.runner, ctx.agent, { launchId: "launch-2" });
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "reply after restart");
  assert.equal(agentMessages(ctx.db, ctx.agent.id)[0].content, "重启后的回复");
  assert.equal(ctx.runner.stateView(ctx.agent.id).scopes[0].queued, 0);
});

test("crash recovery: a new runner on the same DB restores and flushes persisted queue", async (t) => {
  const never = () => new Promise(() => {});
  const ctx = setup(t, { script: [never] });
  await start(ctx.runner, ctx.agent);
  const item = deliver(ctx, "崩溃前排队");
  await until(() => ctx.runner.stateView(ctx.agent.id).scopes[0]?.inflight, "inflight before crash");
  ctx.runner.close(); // 模拟崩溃：in-flight 永不终态，队列已持久化

  const frames2 = [];
  const runner2 = createFamRunner({
    db: ctx.db,
    publicUrl: "http://localhost:0",
    famConfig: famConfig(),
    client: mockClient([completed("恢复后的回复")]),
    receiveFrame: (frame) => frames2.push(frame),
    replay: () => {},
    fanout: async () => ({}),
  });
  t.after(() => runner2.close());
  await start(runner2, ctx.agent, { launchId: "launch-recover" });
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "recovered reply");
  assert.equal(agentMessages(ctx.db, ctx.agent.id)[0].content, "恢复后的回复");
  assert.ok(frames2.some((frame) => frame.type === "agent:deliver:ack" && frame.deliveryId === item.deliveryId));
  assert.equal(runner2.stateView(ctx.agent.id).scopes[0].queued, 0);
});

test("credential change wipes persisted contexts", async (t) => {
  const ctx = setup(t, { script: [completed("首轮")] });
  await start(ctx.runner, ctx.agent);
  deliver(ctx, "建立上下文");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "first reply");
  assert.ok(ctx.db.prepare("SELECT COUNT(*) AS n FROM fam_context_map").get().n >= 1);
  ctx.runner.close();

  const runner2 = createFamRunner({
    db: ctx.db,
    publicUrl: "http://localhost:0",
    famConfig: famConfig({ jwt: fakeJwt(99) }),
    client: mockClient([completed("新凭证首轮")]),
    receiveFrame: () => {},
    replay: () => {},
    fanout: async () => ({}),
  });
  t.after(() => runner2.close());
  await start(runner2, ctx.agent, { launchId: "launch-newcred" });
  deliver({ ...ctx, runner: runner2 }, "新凭证消息");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 2, "new credential reply");
  const state = ctx.db.prepare("SELECT * FROM fam_agent_state WHERE agent_id=?").get(ctx.agent.id);
  assert.equal(state.credential_id, "99");
  const scopes = runner2.stateView(ctx.agent.id).scopes;
  assert.equal(scopes.length, 1);
  assert.equal(scopes[0].contextId, "ctx-1");
});

test("fam reply to a DM thread lands back in the thread", async (t) => {
  const ctx = setup(t, { script: [completed("线程内回复")] });
  await start(ctx.runner, ctx.agent);
  const dm = ensureDm(ctx.db, ctx.human.id, ctx.agent.id);
  const { message: root } = appendMessage(ctx.db, {
    channelId: dm.id, senderId: ctx.human.id, senderType: "human", content: "根消息",
  });
  const thread = createThread(ctx.db, dm.id, root.id);
  const { message } = appendMessage(ctx.db, {
    channelId: thread.id,
    senderId: ctx.human.id,
    senderType: "human",
    content: "线程里的提问",
    threadId: thread.id,
    rootMessageId: root.id,
  });
  deliverySeq += 1;
  const deliveryId = uuid();
  const timestamp = new Date().toISOString();
  ctx.db.prepare(
    `INSERT INTO delivery (id,message_id,agent_id,seq,state,inbox_state,attempts,created_at,updated_at)
     VALUES (?,?,?,?, 'delivered','pending',1,?,?)`,
  ).run(deliveryId, message.id, ctx.agent.id, deliverySeq, timestamp, timestamp);
  const view = {
    seq: deliverySeq,
    message_id: message.id,
    timestamp,
    sender_type: "human",
    sender_name: ctx.human.name,
    sender_description: null,
    channel_type: "thread",
    channel_name: thread.short_id,
    parent_channel_type: "dm",
    parent_channel_name: dm.name,
    content: "线程里的提问",
    attachments: [],
  };
  const sent = ctx.runner.send(ctx.agent.id, {
    type: "agent:deliver", agentId: ctx.agent.id, seq: deliverySeq, deliveryId, message: view,
  }, ctx.agent);
  assert.equal(sent, 1);
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "thread reply");
  const reply = agentMessages(ctx.db, ctx.agent.id)[0];
  assert.equal(reply.content, "线程内回复");
  assert.equal(reply.channel_id, thread.id);
  assert.equal(reply.thread_id, thread.id);
  assert.equal(deliveryRow(ctx.db, deliveryId).state, "delivered");
});

test("fam emits a terminal idle activity frame once the queue drains", async (t) => {
  const ctx = setup(t, { script: [completed("首轮回复"), completed("二轮回复")] });
  await start(ctx.runner, ctx.agent);
  const activities = () => ctx.frames.filter((frame) => frame.type === "agent:activity");
  deliver(ctx, "首轮提问");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "first reply");
  // 终态后最后一帧必须是 idle，否则 presence 永远停在“处理中”。
  await until(() => activities().at(-1)?.detailKind === "idle", "idle after completion");
  assert.equal(activities().at(-1).activityKind, "online");
  const before = activities().length;
  deliver(ctx, "二轮提问");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 2, "second reply");
  await until(() => {
    const tail = activities().slice(before);
    return tail.at(-1)?.detailKind === "idle" && tail.some((frame) => frame.detailKind !== "idle");
  }, "busy frames then idle again");
  // idle 去重：不得出现连续两帧 idle。
  const kinds = activities().map((frame) => frame.detailKind);
  assert.ok(!kinds.some((kind, index) => kind === "idle" && kinds[index + 1] === "idle"));
});

test("fam emits concrete working evidence frames so the board can show working", async (t) => {
  const ctx = setup(t, { script: [completed("收到")] });
  await start(ctx.runner, ctx.agent);
  deliver(ctx, "干活");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "reply");
  const activities = ctx.frames.filter((frame) => frame.type === "agent:activity");
  // 受理/WORKING 必须上报具体动作帧（看板 NEUTRAL_KINDS 之外），
  // 否则 working 永远判 false，头部状态栏看不到活跃。
  assert.ok(activities.some((frame) => frame.detailKind === "fam_task_working"));
  assert.ok(activities.some((frame) => frame.detailKind === "fam_task_working" && /task submitted/.test(frame.detail)));
  // 终态后刷新定时器必须清除：不得再冒新的 working 帧。
  await until(() => activities.at(-1)?.detailKind === "idle", "idle after completion");
  const count = activities.filter((frame) => frame.detailKind === "fam_task_working").length;
  await delay(30);
  assert.equal(activities.filter((frame) => frame.detailKind === "fam_task_working").length, count);
});

// ---- 定时任务指令（方案 A：服务端代建 + 到期主动唤醒） ----

test("applyReminderDirectives replaces blocks in place; bad JSON and unclosed blocks are safe", () => {
  const seen = [];
  const out = applyReminderDirectives(
    '前文\n[agora-reminder]\n{"title":"a","delaySeconds":60}\n[/agora-reminder]\n后文',
    (directive, parseError) => {
      seen.push({ directive, parseError });
      return "[回执A]";
    },
  );
  assert.equal(out, "前文\n[回执A]\n后文");
  assert.deepEqual(seen, [{ directive: { title: "a", delaySeconds: 60 }, parseError: null }]);

  const bad = applyReminderDirectives("[agora-reminder]不是JSON[/agora-reminder]", (directive, parseError) => {
    assert.equal(directive, null);
    assert.equal(parseError, "invalid_json");
    return "[回执B]";
  });
  assert.equal(bad, "[回执B]");

  // 未闭合块不匹配：原文保留，不丢消息。
  const unclosed = "[agora-reminder]{\"title\":\"x\"";
  assert.equal(applyReminderDirectives(unclosed, () => "X"), unclosed);

  // handler 抛异常 → 异常回执，不影响其余文本。
  const thrown = applyReminderDirectives("[agora-reminder]{}[/agora-reminder]尾", () => {
    throw new Error("boom");
  });
  assert.match(thrown, /定时指令处理异常：boom/);
  assert.match(thrown, /尾$/);
});

test("addendum declares reminder directives and bans platform cron tools in both modes", () => {
  for (const useSandbox of [false, true]) {
    const addendum = buildFamAddendum({ displayName: "famtest", useSandbox });
    assert.match(addendum, /\[agora-reminder\]/);
    assert.match(addendum, /delaySeconds/);
    assert.match(addendum, /CronCreate/);
    assert.match(addendum, /ScheduleWakeup/);
    assert.match(addendum, /Reminder fired/);
  }
});

test("reminder directive in a reply creates a scheduled reminder anchored to the triggering message", async (t) => {
  const reply = '好的，五分钟后发笑话。\n[agora-reminder]\n{"title":"发笑话","delaySeconds":300}\n[/agora-reminder]';
  const ctx = setup(t, { script: [completed(reply)] });
  await start(ctx.runner, ctx.agent);
  const item = deliver(ctx, "五分钟后给我讲个笑话");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "reply with receipt");
  const content = agentMessages(ctx.db, ctx.agent.id)[0].content;
  assert.match(content, /⏰ 已创建定时提醒：「发笑话」/);
  assert.ok(!content.includes("[agora-reminder]"));
  const rows = ctx.db.prepare("SELECT * FROM reminder WHERE owner_agent_id=?").all(ctx.agent.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "发笑话");
  assert.equal(rows[0].status, "scheduled");
  assert.equal(rows[0].msg_id, item.message.id);
  assert.equal(rows[0].channel_id, ctx.general.id);
  assert.ok(Date.parse(rows[0].fire_at) > Date.now());
});

test("invalid directives yield failure receipts without creating reminder rows", async (t) => {
  const reply = '[agora-reminder]{"delaySeconds":300}[/agora-reminder]\n[agora-reminder]坏JSON[/agora-reminder]';
  const ctx = setup(t, { script: [completed(reply)] });
  await start(ctx.runner, ctx.agent);
  deliver(ctx, "定时");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "failure receipts");
  const content = agentMessages(ctx.db, ctx.agent.id)[0].content;
  assert.match(content, /定时提醒创建失败/);
  assert.match(content, /定时指令解析失败（invalid_json）/);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM reminder").get().n, 0);
});

test("directive inside a target block keeps the receipt in that target channel", async (t) => {
  const reply = '[target=#ALL]\n提醒已安排\n[agora-reminder]{"title":"tick","delaySeconds":60}[/agora-reminder]\n[/target]';
  const ctx = setup(t, { script: [completed(reply)] });
  await start(ctx.runner, ctx.agent);
  deliver(ctx, "安排提醒");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "targeted receipt");
  const message = agentMessages(ctx.db, ctx.agent.id)[0];
  assert.equal(message.channel_id, ctx.general.id);
  assert.match(message.content, /⏰ 已创建定时提醒：「tick」/);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM reminder WHERE title='tick'").get().n, 1);
});

test("fired reminder wakes the FAM agent via hub delivery and the reply lands in the channel", async (t) => {
  const ctx = setup(t, { script: [completed("首轮收到"), completed("哈哈，笑话来了：……")] });
  await start(ctx.runner, ctx.agent);
  const item = deliver(ctx, "给我设个提醒");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "first reply");
  const { reminder } = createReminder(ctx.db, ctx.agent, {
    title: "讲笑话", delaySeconds: 60, msgId: item.message.id,
  });
  // 模拟 reminderScheduler 到期：fireReminder 产生 system 回执并只投作者。
  const captured = [];
  const hub = {
    noteMessage() {},
    deliver(message, recipients, options) { captured.push({ message, recipients, options }); },
  };
  const fired = fireReminder(ctx.db, hub, reminder.reminderId, {
    nowMs: Date.parse(reminder.fireAt) + 1_000,
  });
  assert.ok(fired.receiptMessageId);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].recipients[0].id, ctx.agent.id);
  assert.equal(captured[0].options.routeDetail, "reminder_fire");
  // hub 路由后 famRunner 收到 agent:deliver（sendToAgent 按 computer_id 分发）。
  const receipt = captured[0].message;
  deliverySeq += 1;
  const deliveryId = uuid();
  const timestamp = new Date().toISOString();
  ctx.db.prepare(
    `INSERT INTO delivery (id,message_id,agent_id,seq,state,inbox_state,attempts,created_at,updated_at)
     VALUES (?,?,?,?, 'delivered','pending',1,?,?)`,
  ).run(deliveryId, receipt.id, ctx.agent.id, deliverySeq, timestamp, timestamp);
  const sent = ctx.runner.send(ctx.agent.id, {
    type: "agent:deliver",
    agentId: ctx.agent.id,
    seq: deliverySeq,
    deliveryId,
    message: {
      seq: deliverySeq,
      message_id: receipt.id,
      timestamp,
      sender_type: "system",
      sender_name: "system",
      sender_description: null,
      channel_type: "channel",
      channel_name: ctx.general.name,
      content: receipt.content,
      attachments: [],
    },
  }, ctx.agent);
  assert.equal(sent, 1);
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 2, "wake-up reply");
  const wakeReply = agentMessages(ctx.db, ctx.agent.id)[1];
  assert.equal(wakeReply.content, "哈哈，笑话来了：……");
  assert.equal(wakeReply.channel_id, ctx.general.id);
  // 唤醒轮注入的文本必须带 Reminder fired 回执内容。
  assert.match(ctx.mock.calls[1].text, /Reminder fired: "讲笑话"/);
});

test("protocol upgrade re-injects the addendum for existing contexts after restart", async (t) => {
  const ctx = setup(t, { script: [completed("首轮")], configOverrides: {} });
  await start(ctx.runner, ctx.agent);
  deliver(ctx, "建立上下文");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 1, "first reply");
  assert.ok(ctx.mock.calls[0].text.includes("[agora-reminder]"));
  ctx.runner.close();

  // 同 DB 新 runner（模拟服务重启/协议升级）：存量 context 续聊也补注新约定。
  const mock2 = mockClient([completed("续轮")]);
  const runner2 = createFamRunner({
    db: ctx.db,
    publicUrl: "http://localhost:0",
    famConfig: famConfig(),
    client: mock2,
    receiveFrame: () => {},
    replay: () => {},
    fanout: async () => ({}),
  });
  t.after(() => runner2.close());
  await start(runner2, ctx.agent, { launchId: "launch-upgrade" });
  deliver({ ...ctx, runner: runner2 }, "续聊消息");
  await until(() => agentMessages(ctx.db, ctx.agent.id).length === 2, "second reply");
  assert.ok(mock2.calls[0].text.includes("定时任务/提醒必须用指令块创建"));
  assert.equal(mock2.calls[0].contextId, "ctx-1");
});

test("shared JWT across agents keeps per-agent X-FAM-User-Id (client cache must key on userId)", async (t) => {
  const db = openDatabase({ path: ":memory:" });
  t.after(() => db.close());
  seedMembers(db);
  const general = ensureGeneral(db);
  const human = getMemberByName(db, "chencheng");
  const jwt = fakeJwt(46);
  const baseUrl = "https://fam.example.com";

  const mkAgent = (name, userId, tokenIndex) => {
    const a = upsertMember(db, {
      kind: "agent", name, credentialKey: mintAgentToken(tokenIndex), computerId: config.famComputerId,
    });
    addChannelMember(db, general.id, a.id);
    // 两个 agent 共用同一 JWT/baseUrl/沙箱开关，仅工号不同。
    saveCloudCredential(db, a.id, "fam", { baseUrl, secret: jwt, userId, useSandbox: true });
    return a;
  };
  const agentA = mkAgent("fam_a", "174460", 7);
  const agentB = mkAgent("fam_b", "69929", 8);

  const built = [];
  const clientFor = (cred) => {
    const mock = mockClient([completed("ok-" + cred.userId)]);
    built.push({ userId: String(cred.userId), mock });
    return mock;
  };
  const runner = createFamRunner({
    db,
    publicUrl: "http://localhost:0",
    famConfig: famConfig({ jwt, baseUrl }),
    clientFor,
    receiveFrame: () => {},
    replay: () => {},
    fanout: async () => ({}),
    noteSend: () => {},
    consumeResponded: () => {},
  });
  t.after(() => runner.close());

  // 先启动 A（174460），再启动 B（69929）：复现“先发者缓存 client 被后者复用”的串号场景。
  await start(runner, agentA, { launchId: "launch-a" });
  await start(runner, agentB, { launchId: "launch-b" });

  const deliverTo = (agent, content) => {
    const { message } = appendMessage(db, {
      channelId: general.id, senderId: human.id, senderType: "human", content,
    });
    deliverySeq += 1;
    const deliveryId = uuid();
    const timestamp = new Date().toISOString();
    db.prepare(
      `INSERT INTO delivery (id,message_id,agent_id,seq,state,inbox_state,attempts,created_at,updated_at)
       VALUES (?,?,?,?, 'delivered','pending',1,?,?)`,
    ).run(deliveryId, message.id, agent.id, deliverySeq, timestamp, timestamp);
    const sent = runner.send(agent.id, {
      type: "agent:deliver", agentId: agent.id, seq: deliverySeq, deliveryId,
      message: {
        seq: deliverySeq, message_id: message.id, timestamp,
        sender_type: "human", sender_name: human.name, sender_description: null,
        channel_type: "channel", channel_name: general.name, content, attachments: [],
      },
    }, agent);
    assert.equal(sent, 1);
  };

  deliverTo(agentA, "查账号 A");
  await until(() => agentMessages(db, agentA.id).length === 1, "A reply");
  deliverTo(agentB, "查账号 B");
  await until(() => agentMessages(db, agentB.id).length === 1, "B reply");

  // 缓存键必须区分工号：两个独立 client，各用自己的工号。
  assert.equal(built.length, 2);
  assert.deepEqual(built.map((b) => b.userId).sort(), ["174460", "69929"]);
  assert.equal(agentMessages(db, agentA.id)[0].content, "ok-174460");
  assert.equal(agentMessages(db, agentB.id)[0].content, "ok-69929");
});