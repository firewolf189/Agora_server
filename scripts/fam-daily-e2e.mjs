// FAM 真实环境 e2e（日常 fin-agent-management.taobao.net，credential_id=41）
// —— per-agent 凭证路径（设计见 DOC/云端Agent凭证per-agent配置设计.md）。
// 用法：node scripts/fam-daily-e2e.mjs
// 凭证素材从 server/.fam-daily.env 读取，但不注入 env：经 probe 验证后
// saveCloudCredential 落库，证明"用户创建 agent 时填入凭证"的新链路。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cred = {};
for (const line of fs.readFileSync(path.join(root, ".fam-daily.env"), "utf8").split("\n")) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) cred[m[1]] = m[2].trim();
}
// 清掉 shell 残留，确保 config 快照为"无 env 凭证"部署（虚拟机器仍常驻）。
for (const key of Object.keys(process.env)) {
  if (key.startsWith("FAM_") || key.startsWith("CLOUD_AGENT_")) delete process.env[key];
}

const { createApp } = await import("../src/index.js");
const { config, famEnabled } = await import("../src/config.js");
const { ensureGeneral, addChannelMember } = await import("../src/channels.js");
const { getMemberByName, getMemberById, upsertMember, mintAgentToken } = await import("../src/members.js");
const { appendMessage } = await import("../src/messages.js");
const { saveCloudCredential, cloudCredentialView, probeCloudCredential } = await import("../src/cloudCredentials.js");

if (famEnabled()) throw new Error("env should be empty for per-agent e2e");
const agentCode = cred.FAM_AGENT_CODE || "cc_test";

async function until(predicate, label, timeoutMs = 120_000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await delay(200);
  }
}

const app = createApp({ dbPath: ":memory:", fanoutMode: "mention" });
try {
  // 1. 无 env 虚拟机器常驻 + 模型检测
  const machine = app.db.prepare("SELECT id FROM computer WHERE id=?").get(config.famComputerId);
  if (!machine) throw new Error("fam virtual machine missing without env");
  const models = await app.hub.detectRuntimeModels(config.famComputerId, "fam");
  console.log("[1] virtual machine present without env; models default:", models.default);

  // 2. 建 agent（model 即 agent_code）+ 草稿凭证 probe（D4 填完即验证）
  const general = ensureGeneral(app.db);
  const human = getMemberByName(app.db, "chencheng");
  const created = upsertMember(app.db, {
    kind: "agent", name: "famdaily", credentialKey: mintAgentToken(11),
    computerId: config.famComputerId, runtime: "fam", model: agentCode,
  });
  addChannelMember(app.db, general.id, created.id);
  const probe = await probeCloudCredential({
    runtime: "fam", baseUrl: cred.FAM_BASE_URL, secret: cred.FAM_JWT,
    userId: cred.FAM_USER_ID, agentCode,
  });
  console.log("[2] probe:", JSON.stringify(probe));
  if (!probe.ok) throw new Error(`probe failed: ${probe.code} ${probe.message}`);

  // 3. per-agent 凭证落库 + 脱敏视图 + 启动（真实 card 探活）
  saveCloudCredential(app.db, created.id, "fam", {
    baseUrl: cred.FAM_BASE_URL, secret: cred.FAM_JWT, userId: cred.FAM_USER_ID,
  });
  const view = cloudCredentialView(app.db, getMemberById(app.db, created.id));
  console.log("[3] credential view:", JSON.stringify(view));
  if (view.source !== "agent" || JSON.stringify(view).includes(cred.FAM_JWT)) {
    throw new Error("masked credential view broken");
  }
  const agent = getMemberById(app.db, created.id);
  const startResult = await app.hub.startAgents([agent]).completion;
  console.log("[3] start:", JSON.stringify(startResult));
  if (!startResult.ok) throw new Error(`start failed: ${startResult.error}`);

  const replyCount = () => app.db.prepare("SELECT COUNT(*) AS n FROM message WHERE sender_id=?").get(agent.id).n;
  const lastReply = () => app.db.prepare("SELECT content FROM message WHERE sender_id=? ORDER BY seq DESC LIMIT 1").get(agent.id)?.content;

  // 4. 第一条：记暗号（首轮，无 contextId，注入 addendum）
  const first = appendMessage(app.db, {
    channelId: general.id, senderId: human.id, senderType: "human",
    content: "@famdaily 这是真实链路验证。请记住暗号：紫色长颈鹿。只回复：已记住。",
  });
  app.fanout(first.message);
  await until(() => replyCount() >= 1, "first real reply");
  console.log("[4] reply1:", lastReply());

  // 5. 第二条：问暗号（续聊，验证 contextId 多轮记忆）
  const second = appendMessage(app.db, {
    channelId: general.id, senderId: human.id, senderType: "human",
    content: "@famdaily 暗号是什么？只回复暗号本身。",
  });
  app.fanout(second.message);
  await until(() => replyCount() >= 2, "second real reply");
  const reply2 = lastReply();
  console.log("[5] reply2:", reply2);
  if (!reply2.includes("紫色长颈鹿")) throw new Error("context continuation failed: 暗号未命中");

  // 6. 回执 + context 持久化 + 隔离维度（credential_id/user_id/env）
  await until(() => app.db.prepare("SELECT COUNT(*) AS n FROM delivery WHERE agent_id=? AND state='acked'").get(agent.id).n >= 2, "deliveries acked");
  const scopeRow = app.db.prepare("SELECT context_id FROM fam_context_map WHERE agent_id=? AND scope_key=?").get(agent.id, general.id);
  const stateRow = app.db.prepare("SELECT credential_id,user_id,env FROM fam_agent_state WHERE agent_id=?").get(agent.id);
  console.log("[6] deliveries acked, context_id:", scopeRow?.context_id, "state:", JSON.stringify(stateRow));
  if (!scopeRow?.context_id) throw new Error("context not persisted");
  if (stateRow?.credential_id !== String(probe.credentialId)) throw new Error("credential_id mismatch");

  // 7. 停止
  const stopResult = await app.hub.stopAgents([agent]).completion;
  console.log("[7] stop:", JSON.stringify(stopResult), "isStarted:", app.hub.isStarted(agent.id));
  if (!stopResult.ok) throw new Error(`stop failed: ${stopResult.error}`);

  console.log("REAL-DAILY-E2E PASS (per-agent credential)");
} finally {
  app.close();
}