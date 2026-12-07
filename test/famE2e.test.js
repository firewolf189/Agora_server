// FAM-1 本地全栈 e2e：起一个 mock FAM A2A SSE 服务，让真实 createApp（famEnabled）
// 走完整接线 index → daemonHub → daemonWs(fam 分流) → famRunner → HTTP SSE →
// 回复代发 → fanout → 落库。覆盖单测未触及的集成路径（生命周期/路由/回执）。
// 真实线上 e2e 需 FAM 凭证，另行执行；本测试不依赖外网。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";

async function until(predicate, label = "condition", timeoutMs = 8000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await delay(10);
  }
}

test("FAM full-stack e2e through the real server wiring", async (t) => {
  // ---- 1. mock FAM A2A 服务（card + SSE） ----
  const rpcRequests = [];
  const mock = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (req.url.endsWith("/.well-known/agent-card.json")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "cc_test", capabilities: { streaming: true } }));
        return;
      }
      const parsed = JSON.parse(body);
      rpcRequests.push(parsed);
      const text = parsed.params.message.parts[0].text;
      const incomingContext = parsed.params.message.contextId || null;
      const contextId = incomingContext || "ctx-e2e";
      const marker = text.includes("第二条") ? "第二条" : "第一条";
      const reply = `E2E回复[${marker}|${incomingContext ? "续聊" : "首轮"}]`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      send({ result: { task: { id: "task-e2e", contextId } } });
      send({ result: { statusUpdate: { taskId: "task-e2e", contextId, status: { state: "TASK_STATE_WORKING" } } } });
      send({ result: { artifactUpdate: { taskId: "task-e2e", contextId, append: false, artifact: { parts: [{ text: reply }] } } } });
      send({ result: { statusUpdate: { status: { state: "TASK_STATE_COMPLETED" } } } });
      res.end();
    });
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  const port = mock.address().port;
  t.after(() => mock.close());

  // ---- 2. 注入 env 后动态导入（config 在导入时快照 env） ----
  process.env.FAM_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.FAM_JWT = `h.${Buffer.from(JSON.stringify({ credential_id: 18 })).toString("base64url")}.s`;
  process.env.FAM_USER_ID = "69929";
  process.env.FAM_AGENT_CODE = "cc_test";
  process.env.FAM_BACKOFF_BASE_MS = "100";
  process.env.FAM_BACKOFF_MAX_MS = "1000";
  const { createApp } = await import("../src/index.js");
  const { config, famEnabled } = await import("../src/config.js");
  const { ensureGeneral, addChannelMember } = await import("../src/channels.js");
  const { getMemberByName, getMemberById, upsertMember, mintAgentToken } = await import("../src/members.js");
  const { appendMessage } = await import("../src/messages.js");
  assert.equal(famEnabled(), true);

  const app = createApp({ dbPath: ":memory:", fanoutMode: "mention" });
  t.after(() => app.close());

  // ---- 3. FAM 虚拟机器已就绪且在线 ----
  const famComputer = app.db.prepare("SELECT * FROM computer WHERE id=?").get(config.famComputerId);
  assert.ok(famComputer, "fam computer ensured");
  const models = await app.hub.detectRuntimeModels(config.famComputerId, "fam");
  assert.equal(models.default, "cc_test");
  assert.equal(models.models[0].id, "cc_test");

  // ---- 4. 建 fam agent 并启动（走 daemonHub 生命周期） ----
  const general = ensureGeneral(app.db);
  const human = getMemberByName(app.db, "chencheng");
  const created = upsertMember(app.db, {
    kind: "agent",
    name: "famagent",
    credentialKey: mintAgentToken(11),
    computerId: config.famComputerId,
  });
  addChannelMember(app.db, general.id, created.id);
  const agent = getMemberById(app.db, created.id);

  const started = app.hub.startAgents([agent]);
  const startResult = await started.completion;
  assert.equal(startResult.ok, true, `start failed: ${startResult.error}`);
  assert.equal(startResult.started, true);
  assert.equal(app.hub.isStarted(agent.id), true);

  // ---- 5. 人类 mention 消息 → fanout → famRunner → SSE → 代发回群 ----
  const first = appendMessage(app.db, {
    channelId: general.id, senderId: human.id, senderType: "human", content: "@famagent 第一条",
  });
  app.fanout(first.message);
  await until(() => app.db.prepare(
    "SELECT COUNT(*) AS n FROM message WHERE sender_id=? AND content LIKE 'E2E回复%'",
  ).get(agent.id).n >= 1, "first reply lands in channel");
  const reply1 = app.db.prepare(
    "SELECT content FROM message WHERE sender_id=? ORDER BY seq DESC LIMIT 1",
  ).get(agent.id);
  assert.equal(reply1.content, "E2E回复[第一条|首轮]");
  assert.equal(rpcRequests.length, 1);
  assert.equal(rpcRequests[0].params.message.contextId, undefined);
  assert.match(rpcRequests[0].params.message.parts[0].text, /Agora 群聊接入约定/);

  // ---- 6. 第二条续聊：携带 contextId，不再注入 addendum ----
  const second = appendMessage(app.db, {
    channelId: general.id, senderId: human.id, senderType: "human", content: "@famagent 第二条",
  });
  app.fanout(second.message);
  await until(() => app.db.prepare(
    "SELECT COUNT(*) AS n FROM message WHERE sender_id=? AND content LIKE 'E2E回复%'",
  ).get(agent.id).n >= 2, "second reply lands in channel");
  const reply2 = app.db.prepare(
    "SELECT content FROM message WHERE sender_id=? ORDER BY seq DESC LIMIT 1",
  ).get(agent.id);
  assert.equal(reply2.content, "E2E回复[第二条|续聊]");
  assert.equal(rpcRequests.length, 2);
  assert.equal(rpcRequests[1].params.message.contextId, "ctx-e2e");
  assert.doesNotMatch(rpcRequests[1].params.message.parts[0].text, /Agora 群聊接入约定/);

  // ---- 7. 回执结算：两条 delivery 均 acked，context 已持久化 ----
  await until(() => app.db.prepare(
    "SELECT COUNT(*) AS n FROM delivery WHERE agent_id=? AND state='acked'",
  ).get(agent.id).n >= 2, "deliveries acked");
  const scopeRow = app.db.prepare(
    "SELECT context_id FROM fam_context_map WHERE agent_id=? AND scope_key=?",
  ).get(agent.id, general.id);
  assert.equal(scopeRow.context_id, "ctx-e2e");

  // ---- 8. 停止 → 生命周期 inactive ----
  const stopped = app.hub.stopAgents([agent]);
  const stopResult = await stopped.completion;
  assert.equal(stopResult.ok, true);
  assert.equal(app.hub.isStarted(agent.id), false);
});