// FAM (Fin-Agent-Management) A2A runner（FAM-1 对话适配器）。
// 把 daemon 风格帧（agent:start / agent:deliver / agent:stop）桥接到 FAM A2A
// JSON-RPC 2.0 SSE 接口，回复经文本协议解析后以该 agent 身份代发回群聊。
// 与 cloudAgentRunner 同构：delivery 行留在 DB，状态/活动帧经 receiveFrame
// 回流，外层 daemonHub 生命周期与活动看板零改动。
// 关键差异（实测结论，见设计文档 2.x）：
// - 忙时硬拒绝（-32602 Context is busy）→ 按 contextId 排队 + 指数退避 + 终态冲刷；
// - contextId 服务端派生，首轮不传、从 task.contextId 回填；
// - 统一 SSE（SendStreamingMessage）绕开线上 60s 网关同步超时。
import { assertChannelMember, getChannelById, listChannelMembers, resolveTarget } from "./channels.js";
import { computeTarget, preview } from "./cloudMessageFormat.js";
import { credentialFingerprint, resolveFamConfig, safeEnvFromBaseUrl } from "./cloudCredentials.js";
import { config } from "./config.js";
import { now } from "./db.js";
import { buildFamAddendum, parseFamReply, renderFamMessage, renderFamRoster, applyReminderDirectives, FAM_ADDENDUM_VERSION } from "./famProtocol.js";
import { uuid } from "./ids.js";
import { appendMessage } from "./messages.js";
import { getMemberById } from "./members.js";
import { createReminder } from "./reminders.js";
import { ensureSystemMember, SYSTEM_SENDER_ID } from "./reminderScheduler.js";

export class FamApiError extends Error {
  constructor(message, { status = 0, code = "fam_request_failed", body = null } = {}) {
    super(message);
    this.name = "FamApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

// JWT 只解 payload 取 credential_id（隔离维度），不验签、不落库本体。
export function credentialIdFromJwt(jwt) {
  try {
    const payload = JSON.parse(Buffer.from(String(jwt).split(".")[1], "base64url").toString("utf8"));
    return String(payload.credential_id ?? "unknown");
  } catch {
    return "unknown";
  }
}

export function envFromBaseUrl(baseUrl) {
  return /\.taobao\.net(?::\d+)?$/i.test(new URL(baseUrl).host) ? "daily" : "prod";
}

// FAM 平台地址是部署级公共知识，写死在服务端；用户只选环境（日常/线上），
// 不手填 URL。域名来源：DOC/FAM平台A2A接入设计方案.md 环境表。
export const FAM_ENV_BASE_URLS = Object.freeze({
  daily: "https://fin-agent-management.taobao.net",
  prod: "https://fin-agent-management.alibaba-inc.com",
});

export function createFamClient({
  baseUrl = config.fam.baseUrl,
  jwt = config.fam.jwt,
  userId = config.fam.userId,
  requestTimeoutMs = config.fam.requestTimeoutMs,
  sseReadTimeoutMs = config.fam.sseReadTimeoutMs,
  fetchImpl = globalThis.fetch,
  // 带沙箱容器（FAM-1.5）：平台侧头开关；默认 false = FAM-1 纯对话。
  useSandbox = false,
} = {}) {
  function headers(extra = {}) {
    return {
      Authorization: `Bearer ${jwt}`,
      "X-FAM-User-Id": String(userId),
      "A2A-Version": "1.0",
      ...(useSandbox ? { "X-FAM-Use-Sandbox": "true" } : {}),
      ...extra,
    };
  }

  async function agentCard(agentCode) {
    if (!baseUrl || !jwt) throw new FamApiError("fam is not configured", { code: "fam_disabled" });
    const url = `${baseUrl}/a2a/agents/${encodeURIComponent(agentCode)}/.well-known/agent-card.json`;
    let response;
    try {
      response = await fetchImpl(url, { headers: headers(), signal: AbortSignal.timeout(requestTimeoutMs) });
    } catch (error) {
      throw new FamApiError(`fam card request failed: ${error.message}`, { code: "fam_unreachable" });
    }
    const text = await response.text();
    if (!response.ok) {
      throw new FamApiError(`fam card HTTP ${response.status}: ${text.slice(0, 200)}`, {
        status: response.status,
        body: text.slice(0, 300),
      });
    }
    try { return JSON.parse(text); } catch { return null; }
  }

  // SSE 一轮对话。resolve 形状：{ state, taskId, contextId, text, rpcError }。
  // rpcError 非空 = HTTP 200 但 JSON-RPC 层拒绝（busy / context expired 等）。
  // 读超时（无事件超过 sseReadTimeoutMs，ping 续命）→ abort → FamApiError
  // code=fam_sse_interrupted，body 带 taskId/contextId 供排障；已收到的
  // artifact 正文随 body.text 保留，供上层 salvage 代发，避免假“未能送达”。
  async function streamMessage({ agentCode, text, contextId = null, onEvent = () => {} }) {
    if (!baseUrl || !jwt) throw new FamApiError("fam is not configured", { code: "fam_disabled" });
    const controller = new AbortController();
    let readTimer = null;
    const armReadTimer = () => {
      clearTimeout(readTimer);
      readTimer = setTimeout(() => controller.abort(), sseReadTimeoutMs);
      readTimer.unref?.();
    };
    const body = {
      jsonrpc: "2.0",
      id: uuid(),
      method: "SendStreamingMessage",
      params: {
        message: {
          messageId: uuid(),
          role: "ROLE_USER",
          ...(contextId ? { contextId } : {}),
          parts: [{ text }],
        },
      },
    };
    let response;
    try {
      armReadTimer();
      response = await fetchImpl(`${baseUrl}/a2a/agents/${encodeURIComponent(agentCode)}`, {
        method: "POST",
        headers: headers({ "Content-Type": "application/json", Accept: "text/event-stream" }),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(readTimer);
      throw new FamApiError(`fam request failed: ${error.message}`, { code: "fam_unreachable" });
    }
    const contentType = response.headers.get("content-type") || "";
    if (!response.ok || !contentType.includes("text/event-stream")) {
      clearTimeout(readTimer);
      const raw = await response.text().catch(() => "");
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch {}
      if (parsed?.error) return { state: "ERROR", taskId: null, contextId, text: "", rpcError: parsed.error };
      throw new FamApiError(`fam HTTP ${response.status}: ${raw.slice(0, 200)}`, {
        status: response.status,
        body: raw.slice(0, 300),
      });
    }
    let buffer = "";
    let acc = "";
    let taskId = null;
    let ctx = contextId;
    let state = "SUBMITTED";
    let rpcError = null;
    const decoder = new TextDecoder();
    const handleLine = (line) => {
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      let event;
      try { event = JSON.parse(payload); } catch { return; }
      if (event.error) { rpcError = event.error; return; }
      const result = event.result || {};
      if (result.task) {
        taskId = result.task.id || taskId;
        ctx = result.task.contextId || ctx;
      }
      if (result.statusUpdate) {
        taskId = result.statusUpdate.taskId || taskId;
        ctx = result.statusUpdate.contextId || ctx;
        const rawState = result.statusUpdate.status?.state || "";
        state = rawState.replace(/^TASK_STATE_/, "") || state;
      }
      if (result.artifactUpdate) {
        const update = result.artifactUpdate;
        taskId = update.taskId || taskId;
        ctx = update.contextId || ctx;
        const chunk = (update.artifact?.parts || []).map((part) => part.text || "").join("");
        acc = update.append ? acc + chunk : chunk;
      }
      onEvent(result);
    };
    try {
      for await (const chunk of response.body) {
        armReadTimer();
        buffer += decoder.decode(chunk, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          handleLine(line);
        }
      }
      if (buffer) handleLine(buffer);
    } catch (error) {
      clearTimeout(readTimer);
      throw new FamApiError(`fam sse interrupted: ${error.message}`, {
        code: "fam_sse_interrupted",
        body: { taskId, contextId: ctx, text: acc },
      });
    }
    clearTimeout(readTimer);
    return { state, taskId, contextId: ctx, text: acc, rpcError };
  }

  return { agentCard, streamMessage };
}

export function createFamRunner({
  db,
  publicUrl,
  computerId = config.famComputerId,
  famConfig = config.fam,
  // 注入 client（测试/兼容路径）：无 per-agent 凭证行时直接使用；
  // 未注入时按 env 默认构建。有凭证行时一律走 clientFor 工厂。
  client = null,
  clientFor = (cred) => createFamClient({ ...famConfig, baseUrl: cred.baseUrl, jwt: cred.jwt, userId: cred.userId, useSandbox: cred.useSandbox }),
  receiveFrame = () => {},
  replay = () => {},
  // 代发与回执：与 /internal/agent-api/send 同一套落库/fanout/结算语义。
  fanout = async () => ({}),
  noteSend = () => {},
  consumeResponded = () => {},
  // FAM 推送模型：消息正文随 A2A 请求送达，服务端受理即视为已读（消费 inbox），
  // 不必等回复；否则看板会把“平台已收到、正在处理”误报为未消费/待回执。
  consumeRead = () => {},
  backoffBaseMs = famConfig.backoffBaseMs,
  backoffMaxMs = famConfig.backoffMaxMs,
  maxBusyRetries = famConfig.maxBusyRetries,
  maxSendRetries = famConfig.maxSendRetries,
  // 5xx 网关类瞬时故障（平台抖动/沙箱实例重建）用长退避撑过分钟级窗口，
  // 与通用错误短重试（maxSendRetries）分开计数。
  gatewayRetryDelaysMs = famConfig.gatewayRetryDelaysMs || [5000, 15000, 45000, 120000],
} = {}) {
  const states = new Map();
  const defaultClient = client || createFamClient(famConfig);
  const injectedClient = Boolean(client);
  const clientCache = new Map();
  let closing = false;

  function clientForResolved(resolved) {
    // 缓存键含工号与容器开关：同凭证不同工号/执行模式必须是不同 client，
    // 否则多个 agent 共用同一 JWT 时会复用首个 client 的 X-FAM-User-Id，导致工号串号。
    const key = `${credentialFingerprint(resolved.baseUrl, resolved.jwt)}|${resolved.userId}|${resolved.useSandbox ? 1 : 0}`;
    if (!clientCache.has(key)) clientCache.set(key, clientFor(resolved));
    return clientCache.get(key);
  }

  function stateFor(agentId) {
    if (!states.has(agentId)) {
      states.set(agentId, {
        agentId,
        agentCode: null,
        displayName: agentId,
        launchId: null,
        client: null,
        started: false,
        stopping: false,
        clientSeq: 0,
        idleReported: false,
        epoch: 0,
        chain: Promise.resolve(),
        scopes: new Map(),
      });
    }
    return states.get(agentId);
  }

  function emitStatus(st, status) {
    receiveFrame({ type: "agent:status", agentId: st.agentId, status, launchId: st.launchId });
  }

  function emitActivity(st, { detailKind, detail }) {
    // idle 是终态标记：队列排空后重复冲刷不得刷屏；任何 busy 帧重置它。
    if (detailKind === "idle") {
      if (st.idleReported) return;
      st.idleReported = true;
    } else {
      st.idleReported = false;
    }
    st.clientSeq += 1;
    receiveFrame({
      type: "agent:activity",
      agentId: st.agentId,
      launchId: st.launchId,
      clientSeq: st.clientSeq,
      observedAtMs: Date.now(),
      detailKind,
      detail,
      activityKind: detailKind === "computer_operation_failed" ? "error" : detailKind === "idle" ? "online" : "busy",
      isHeartbeat: false,
      entries: [],
    });
  }

  function markDeliveryFailed(deliveryId, reason) {
    db.prepare(
      "UPDATE delivery SET state='failed',last_error=?,updated_at=? WHERE id=?",
    ).run(String(reason).slice(0, 500), now(), deliveryId);
  }

  // 最终失败必须在群里可见：只写 delivery 表 + 活动流的话，用户视角就是
  // “发出去石沉大海”。正文里的 @displayName 会被 normalizeMentions 解析成
  // mention（含简称兜底），若不带结构化空列表，fanout 会把这条失败通知再投
  // 给同一个 agent → 再失败 → 再通知，形成自激环刷爆 delivery 表。故必须
  // 显式 mentionIds: []（system 回执不唤醒任何 agent）。同 agent 同频道再加
  // 冷却，避免队列批量失败时刷屏。通知失败不得影响队列推进，整体 try/catch 吞掉。
  const failureNoticeAt = new Map();
  const FAILURE_NOTICE_COOLDOWN_MS = 60_000;
  function notifyDeliveryFailure(st, item, reason) {
    try {
      const channel = getChannelById(db, item.channelId);
      if (!channel || channel.archived_at) return;
      const noticeKey = `${st.agentId}:${channel.id}`;
      const lastNoticeAt = failureNoticeAt.get(noticeKey) || 0;
      if (Date.now() - lastNoticeAt < FAILURE_NOTICE_COOLDOWN_MS) return;
      const hint = reason.startsWith("fam_gateway_retries_exhausted") ? "FAM 网关持续不可用（已多次重试）"
        : reason.startsWith("fam_auth_failed") ? "FAM 凭证失效"
        : reason.startsWith("fam_busy_retries_exhausted") ? "FAM 会话持续繁忙"
        : reason.startsWith("fam_sse_interrupted") ? "FAM 响应流中断"
        : reason.startsWith("fam_task_") ? "FAM 任务执行失败"
        : "FAM 投递失败";
      ensureSystemMember(db);
      const { message, duplicate } = appendMessage(db, {
        channelId: channel.id,
        senderId: SYSTEM_SENDER_ID,
        senderType: "system",
        content: `⚠️ 消息未能送达 @${st.displayName}：${hint}，请稍后重发。`,
        // 结构化空列表抑制正文 @displayName 的文本解析，确保零收件人。
        mentionIds: [],
        threadId: channel.kind === "thread" ? channel.id : null,
        rootMessageId: channel.kind === "thread" ? channel.root_message_id : null,
      });
      failureNoticeAt.set(noticeKey, Date.now());
      if (!duplicate) fanout(message).catch(() => {});
    } catch {
      // 群提示是兜底体验，失败不影响主流程
    }
  }

  // ---- scope（每 channel/thread/DM 一个 contextId）持久化 ----

  function scopeFor(st, scopeKey) {
    if (!st.scopes.has(scopeKey)) {
      st.scopes.set(scopeKey, {
        scopeKey,
        contextId: null,
        busyTaskId: null,
        lastTaskId: null,
        sandboxMode: 0,
        rosterFingerprint: null,
        addendumVersion: null,
        queue: [],
        inflight: false,
        retries: 0,
        gwRetries: 0,
        retryTimer: null,
        workingTimer: null,
      });
    }
    return st.scopes.get(scopeKey);
  }

  function persistScope(st, scope) {
    db.prepare(
      `INSERT INTO fam_context_map (agent_id,scope_key,context_id,busy_task_id,queue_json,use_sandbox,updated_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(agent_id,scope_key) DO UPDATE SET
         context_id=excluded.context_id,
         busy_task_id=excluded.busy_task_id,
         queue_json=excluded.queue_json,
         use_sandbox=excluded.use_sandbox,
         updated_at=excluded.updated_at`,
    ).run(
      st.agentId, scope.scopeKey, scope.contextId, scope.busyTaskId,
      JSON.stringify(scope.queue), scope.sandboxMode ? 1 : 0, now(),
    );
  }

  function loadScopes(st) {
    st.scopes.clear();
    const rows = db.prepare("SELECT * FROM fam_context_map WHERE agent_id=?").all(st.agentId);
    for (const row of rows) {
      const scope = scopeFor(st, row.scope_key);
      scope.contextId = row.context_id || null;
      scope.busyTaskId = row.busy_task_id || null;
      scope.sandboxMode = row.use_sandbox ? 1 : 0;
      try { scope.queue = JSON.parse(row.queue_json || "[]"); } catch { scope.queue = []; }
    }
  }

  function persistAgentState(st, { credentialId, userId, env }) {
    const timestamp = now();
    const previous = db.prepare("SELECT * FROM fam_agent_state WHERE agent_id=?").get(st.agentId);
    // 凭证/工号/agent_code/env 变更 → 旧 context 全部失效（派生维度决定）。
    if (previous && (
      previous.agent_code !== st.agentCode
      || previous.credential_id !== credentialId
      || previous.user_id !== userId
      || previous.env !== env
    )) {
      db.prepare("DELETE FROM fam_context_map WHERE agent_id=?").run(st.agentId);
      st.scopes.clear();
    }
    db.prepare(
      `INSERT INTO fam_agent_state (agent_id,agent_code,credential_id,user_id,env,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(agent_id) DO UPDATE SET
         agent_code=excluded.agent_code,
         credential_id=excluded.credential_id,
         user_id=excluded.user_id,
         env=excluded.env,
         updated_at=excluded.updated_at`,
    ).run(st.agentId, st.agentCode, credentialId, userId, env, previous?.created_at || timestamp, timestamp);
  }

  // ---- 生命周期 ----

  async function startAgent(st, member, frame) {
    // 生命周期不挂在 flush chain 上（在途任务可能永不终态）；每次 start
    // 递增 epoch，旧 flush 的终态回调凭 epoch 作废，不污染新 scope。
    st.epoch += 1;
    st.launchId = frame.launchId || null;
    st.stopping = false;
    st.displayName = member.display_name || member.name;
    const cfg = frame.config || {};
    // model 字段即 FAM agent_code；未指定（default）用 FAM_AGENT_CODE。
    st.agentCode = (cfg.model && cfg.model !== "default" ? cfg.model : famConfig.agentCode) || "";
    // per-agent 凭证解析：行内非空字段优先，空字段回退 famConfig（env）。
    const resolved = resolveFamConfig(db, member, famConfig);
    // 同 stop：延到微任务避开 dispatching 窗口，确保启动失败状态帧也能被生命周期受理（start_rejected 而非 start_timeout）。
    await Promise.resolve();
    if (!st.agentCode) {
      emitStatus(st, "inactive");
      emitActivity(st, { detailKind: "computer_operation_failed", detail: "FAM start failed: no agent_code (set FAM_AGENT_CODE or agent model)" });
      return;
    }
    // 凭证门槛：不齐备且非注入 client 兼容路径 → 启动失败附原因。
    if (!resolved.complete && !(injectedClient && !resolved.hasRow)) {
      emitStatus(st, "inactive");
      emitActivity(st, { detailKind: "computer_operation_failed", detail: "FAM start failed: missing credential (configure the agent cloud credential or FAM_BASE_URL/FAM_JWT/FAM_USER_ID)" });
      return;
    }
    st.client = resolved.hasRow ? clientForResolved(resolved) : defaultClient;
    st.useSandbox = resolved.useSandbox;
    const credentialId = credentialIdFromJwt(resolved.jwt);
    const env = resolved.baseUrl ? (safeEnvFromBaseUrl(resolved.baseUrl) || "unknown") : "unknown";
    persistAgentState(st, { credentialId, userId: String(resolved.userId), env });
    loadScopes(st);
    emitActivity(st, { detailKind: "runtime_starting", detail: `Connecting FAM agent ${st.agentCode} (${st.useSandbox ? "sandbox container" : "text-only"})…` });
    try {
      await st.client.agentCard(st.agentCode);
    } catch (error) {
      st.started = false;
      emitStatus(st, "inactive");
      emitActivity(st, { detailKind: "computer_operation_failed", detail: `FAM start failed: ${error.message}`.slice(0, 500) });
      return;
    }
    if (st.stopping || closing) {
      // card 探活期间被 stop/close：不复活。
      emitStatus(st, "inactive");
      return;
    }
    st.started = true;
    emitStatus(st, "active");
    // 重放 DB pending inbox（复刻 replayCloudAgent 语义），再冲刷恢复的队列。
    replay(st.agentId);
    for (const scope of st.scopes.values()) {
      if (scope.queue.length) scheduleFlush(st, scope, 0);
    }
  }

  async function stopAgent(st) {
    st.stopping = true;
    st.started = false;
    try {
      for (const scope of st.scopes.values()) {
        // 单个 scope 的清理/持久化失败（如 MySQL 桥在 SQL 风暴下抛错）不得
        // 吞掉停止回执：否则上层干等 15s 判 stop_timeout，agent 永远「停不了」。
        try {
          if (scope.retryTimer) {
            clearTimeout(scope.retryTimer);
            scope.retryTimer = null;
          }
          stopWorkingFrames(scope);
          persistScope(st, scope);
        } catch { /* 队列冻结以内存为准，落库失败下次 start 再补 */ }
      }
    } finally {
      // 在途 FAM 任务无法取消（平台无 cancel API）：任务自然跑完，终态回调时
      // 若已 stop 只落日志不代发；队列冻结保留，下次 start 冲刷。
      // 状态帧延到微任务：daemonHub 在 base.stopAgents 同步返回前会置 dispatching，
      // 同步 emit 会被其 agent.status 监听器忽略导致 stop_timeout（与 cloud 的
      // await client.stop 天然异步同理）。回执放 finally 保证必达。
      await Promise.resolve();
      emitStatus(st, "inactive");
    }
  }

  // ---- 投递与排队 ----

  function channelOfDelivery(deliveryId) {
    return db.prepare(
      "SELECT m.channel_id FROM delivery d JOIN message m ON m.id=d.message_id WHERE d.id=?",
    ).get(deliveryId)?.channel_id || null;
  }

  function enqueueDelivery(st, frame) {
    const channelId = channelOfDelivery(frame.deliveryId);
    if (!channelId) {
      markDeliveryFailed(frame.deliveryId, "fam_delivery_message_missing");
      return;
    }
    const scope = scopeFor(st, channelId);
    if (scope.queue.some((item) => item.deliveryId === frame.deliveryId)) return;
    scope.queue.push({
      deliveryId: frame.deliveryId,
      seq: frame.seq,
      channelId,
      view: frame.message,
    });
    persistScope(st, scope);
    if (!scope.inflight && !scope.retryTimer) {
      st.chain = st.chain.then(() => flushScope(st, scope)).catch(() => {});
    }
  }

  function scheduleFlush(st, scope, delay) {
    if (scope.retryTimer) clearTimeout(scope.retryTimer);
    const epoch = st.epoch;
    scope.retryTimer = setTimeout(() => {
      scope.retryTimer = null;
      if (closing || !st.started || st.stopping || st.epoch !== epoch) return;
      st.chain = st.chain.then(() => flushScope(st, scope)).catch(() => {});
    }, delay);
    scope.retryTimer.unref?.();
  }

  // 看板“工作中”只认新鲜的具体动作帧（NEUTRAL_KINDS 之外）：FAM 无工具事件
  // 可见，任务受理/WORKING 就是平台正在干活的具体证据。受理后启动周期刷新，
  // 长任务（>3min 新鲜窗口）期间持续保有 working 证据；终态/停止时清除。
  function startWorkingFrames(st, scope) {
    if (scope.workingTimer) return;
    const epoch = st.epoch;
    const tick = () => {
      scope.workingTimer = null;
      if (closing || !st.started || st.stopping || st.epoch !== epoch || !scope.inflight) return;
      emitActivity(st, { detailKind: "fam_task_working", detail: `FAM task working (${preview(scope.lastTaskId, 40)})` });
      scope.workingTimer = setTimeout(tick, 60_000);
      scope.workingTimer.unref?.();
    };
    scope.workingTimer = setTimeout(tick, 60_000);
    scope.workingTimer.unref?.();
  }

  function stopWorkingFrames(scope) {
    if (scope.workingTimer) {
      clearTimeout(scope.workingTimer);
      scope.workingTimer = null;
    }
  }

  function sourceTarget(view) {
    return computeTarget(view.channel_type, view.channel_name, view.parent_channel_name, view.parent_channel_type);
  }

  function handleStreamEvent(st, scope, item, result) {
    if (result.task) {
      scope.lastTaskId = result.task.id || scope.lastTaskId;
      if (result.task.contextId) scope.contextId = result.task.contextId;
      // 服务端已受理 = 传输回执（与本地 daemon ack 语义对齐）。
      receiveFrame({ type: "agent:deliver:ack", agentId: st.agentId, deliveryId: item.deliveryId, seq: item.seq });
      // 推送模型下正文已随请求送达：受理即已读，立即消费 inbox，
      // 避免看板把“平台已收到、正在处理”误报为未消费/待回执。
      consumeRead(st.agentId, [item.view?.id || item.view?.message_id].filter(Boolean));
      emitActivity(st, { detailKind: "fam_task_working", detail: `FAM task submitted (${preview(result.task.id, 40)})` });
      startWorkingFrames(st, scope);
    }
    if (result.statusUpdate) {
      const state = (result.statusUpdate.status?.state || "").replace(/^TASK_STATE_/, "");
      if (state === "WORKING") {
        emitActivity(st, { detailKind: "fam_task_working", detail: `FAM task working (${preview(scope.lastTaskId, 40)})` });
      }
    }
    if (result.artifactUpdate) {
      const chunk = (result.artifactUpdate.artifact?.parts || []).map((part) => part.text || "").join("");
      if (chunk) emitActivity(st, { detailKind: "model_response_started", detail: preview(chunk) });
    }
  }

  function handleRpcError(st, scope, item, rpcError) {
    const message = String(rpcError?.message || "");
    if (/context is busy/i.test(message)) {
      scope.busyTaskId = message.match(/running task\s+(\S+)/)?.[1] || null;
      scope.retries += 1;
      persistScope(st, scope);
      if (scope.retries > maxBusyRetries) {
        scope.queue.shift();
        scope.retries = 0;
        markDeliveryFailed(item.deliveryId, `fam_busy_retries_exhausted task=${scope.busyTaskId || "?"}`);
        notifyDeliveryFailure(st, item, `fam_busy_retries_exhausted task=${scope.busyTaskId || "?"}`);
        emitActivity(st, { detailKind: "computer_operation_failed", detail: `FAM busy retries exhausted (task ${scope.busyTaskId || "?"})` });
        persistScope(st, scope);
        st.chain = st.chain.then(() => flushScope(st, scope)).catch(() => {});
        return;
      }
      const delay = Math.min(backoffBaseMs * 2 ** (scope.retries - 1), backoffMaxMs);
      scheduleFlush(st, scope, delay);
      return;
    }
    if (/context not found or expired/i.test(message)) {
      // context 失效降级重建：清 contextId 重发（首轮 addendum 重新注入）。
      scope.contextId = null;
      scope.busyTaskId = null;
      scope.retries = 0;
      persistScope(st, scope);
      st.chain = st.chain.then(() => flushScope(st, scope)).catch(() => {});
      return;
    }
    handleSendError(st, scope, item, new FamApiError(`fam rpc error ${rpcError?.code ?? "?"}: ${message}`, { code: "fam_rpc_error" }));
  }

  function handleSendError(st, scope, item, error) {
    if (error.status === 401 || error.status === 403) {
      scope.queue.shift();
      scope.retries = 0;
      markDeliveryFailed(item.deliveryId, `fam_auth_failed: ${error.message}`);
      notifyDeliveryFailure(st, item, `fam_auth_failed: ${error.message}`);
      emitActivity(st, { detailKind: "computer_operation_failed", detail: `FAM auth failed: ${error.message}`.slice(0, 500) });
      persistScope(st, scope);
      st.chain = st.chain.then(() => flushScope(st, scope)).catch(() => {});
      return;
    }
    if (error.status >= 500 && error.status <= 599) {
      // 平台侧瞬时故障：短重试窗口（秒级）撑不过分钟级抖动，
      // 改用递增长退避；耗尽后才标 failed。
      if (scope.gwRetries >= gatewayRetryDelaysMs.length) {
        scope.queue.shift();
        scope.gwRetries = 0;
        markDeliveryFailed(item.deliveryId, `fam_gateway_retries_exhausted: ${error.message}`);
        notifyDeliveryFailure(st, item, `fam_gateway_retries_exhausted: ${error.message}`);
        emitActivity(st, { detailKind: "computer_operation_failed", detail: `FAM gateway retries exhausted: ${error.message}`.slice(0, 500) });
        persistScope(st, scope);
        st.chain = st.chain.then(() => flushScope(st, scope)).catch(() => {});
        return;
      }
      const delay = gatewayRetryDelaysMs[scope.gwRetries];
      scope.gwRetries += 1;
      persistScope(st, scope);
      scheduleFlush(st, scope, delay);
      return;
    }
    scope.retries += 1;
    if (scope.retries > maxSendRetries) {
      scope.queue.shift();
      scope.retries = 0;
      markDeliveryFailed(item.deliveryId, error.message || "fam_send_failed");
      notifyDeliveryFailure(st, item, error.message || "fam_send_failed");
      emitActivity(st, { detailKind: "computer_operation_failed", detail: `FAM delivery failed: ${error.message}`.slice(0, 500) });
      persistScope(st, scope);
      st.chain = st.chain.then(() => flushScope(st, scope)).catch(() => {});
      return;
    }
    persistScope(st, scope);
    scheduleFlush(st, scope, Math.min(500 * scope.retries, 2000));
  }

  async function flushScope(st, scope) {
    // retryTimer 挂起时不得提前冲刷：否则已链上的 flush 会绕过退避窗口立即重发，
    // 长退避（网关抖动/ busy 探测）被击穿。定时器到点会自行冲刷。
    if (closing || !st.started || st.stopping || scope.inflight || scope.retryTimer) return;
    if (!scope.queue.length) {
      // 终态 idle 帧：缺失它时最后一帧 busy（thinking/流式预览）会让
      // presence 永远停在“处理中”，直到下一条消息或 stop 才重置。
      emitActivity(st, { detailKind: "idle", detail: "FAM idle, waiting for messages" });
      return;
    }
    const epoch = st.epoch;
    const item = scope.queue[0];
    scope.inflight = true;
    const mode = st.useSandbox ? 1 : 0;
    if (scope.contextId && scope.sandboxMode !== mode) {
      // 容器开关切换：旧 context 的历史人设/能力声明与新模式不符，
      // 重建 context 让首轮 addendum 按新模式重新注入。
      scope.contextId = null;
      scope.busyTaskId = null;
      emitActivity(st, { detailKind: "runtime_starting", detail: `FAM mode switched to ${mode ? "sandbox container" : "text-only"}, starting new context` });
    }
    scope.sandboxMode = mode;
    const firstTurn = !scope.contextId;
    if (firstTurn) persistScope(st, scope);
    // 名册（带能力）：首轮或相对上轮变化时注入；存量 context 无指纹记录，
    // 升级/重启后首轮自动补注，让 agent 知道“群里有谁、谁擅长什么”。
    // addendum 版本独立追踪：协议升级后存量 context 的下一轮只补新约定，
    // 名册变化只补名册，两者互不连带，避免重复烧 token。
    const rosterMembers = listChannelMembers(db, item.channelId);
    const roster = renderFamRoster(rosterMembers, st.agentId);
    const rosterFingerprint = JSON.stringify(rosterMembers.map((member) => [member.id, member.name, member.display_name, member.description]));
    const injectRoster = firstTurn || scope.rosterFingerprint !== rosterFingerprint;
    const injectAddendum = firstTurn || scope.addendumVersion !== FAM_ADDENDUM_VERSION;
    scope.rosterFingerprint = rosterFingerprint;
    scope.addendumVersion = FAM_ADDENDUM_VERSION;
    const text = (injectAddendum ? `${buildFamAddendum({ displayName: st.displayName, useSandbox: st.useSandbox })}\n\n` : "")
      + (injectRoster && roster ? `${roster}\n\n` : "")
      + renderFamMessage(item.view, { useSandbox: st.useSandbox });
    let result;
    try {
      result = await st.client.streamMessage({
        agentCode: st.agentCode,
        text,
        contextId: scope.contextId,
        onEvent: (event) => handleStreamEvent(st, scope, item, event),
      });
    } catch (error) {
      scope.inflight = false;
      stopWorkingFrames(scope);
      if (closing || st.stopping || st.epoch !== epoch) return; // 队列冻结保留，下次 start 冲刷
      if (error.code === "fam_sse_interrupted") {
        // 断流但任务可能仍在跑：不盲目重发（会撞 busy）。
        // 已收到 artifact 正文 → 回复其实已产出，只是流被读超时掐断：
        // salvage 代发正文，不报“未能送达”；无正文才标 failed 附 taskId，
        // 下一条出队时若 context 仍忙会自然进入退避探测。
        const salvaged = String(error.body?.text || "").trim();
        scope.queue.shift();
        scope.retries = 0;
        scope.gwRetries = 0;
        if (salvaged) {
          scope.busyTaskId = null;
          persistScope(st, scope);
          emitActivity(st, { detailKind: "model_response_started", detail: `FAM reply salvaged after SSE interruption (task ${error.body?.taskId || scope.lastTaskId || "?"})` });
          if (st.started && !st.stopping && !closing) {
            await deliverReply(st, scope, item, salvaged);
          }
          st.chain = st.chain.then(() => flushScope(st, scope)).catch(() => {});
          return;
        }
        markDeliveryFailed(item.deliveryId, `fam_sse_interrupted task=${error.body?.taskId || scope.lastTaskId || "?"}`);
        notifyDeliveryFailure(st, item, `fam_sse_interrupted task=${error.body?.taskId || scope.lastTaskId || "?"}`);
        emitActivity(st, { detailKind: "computer_operation_failed", detail: `FAM SSE interrupted (task ${error.body?.taskId || "?"})` });
        persistScope(st, scope);
        scheduleFlush(st, scope, backoffBaseMs);
        return;
      }
      handleSendError(st, scope, item, error);
      return;
    }
    scope.inflight = false;
    stopWorkingFrames(scope);
    if (st.epoch !== epoch) return; // stop/restart 已换代：旧终态不得写回新 scope
    scope.gwRetries = 0; // HTTP 层已成功（无论任务终态），网关退避计数归零
    if (result.contextId) scope.contextId = result.contextId;
    if (result.taskId) scope.lastTaskId = result.taskId;
    if (result.rpcError) {
      persistScope(st, scope);
      handleRpcError(st, scope, item, result.rpcError);
      return;
    }
    if (result.state === "COMPLETED") {
      scope.queue.shift();
      scope.retries = 0;
      scope.busyTaskId = null;
      persistScope(st, scope);
      if (st.started && !st.stopping && !closing) {
        await deliverReply(st, scope, item, result.text);
      }
      st.chain = st.chain.then(() => flushScope(st, scope)).catch(() => {});
      return;
    }
    // 无终态但已收到正文（流正常关闭却缺 COMPLETED 帧）：同样 salvage 代发，
    // 不报失败。FAILED / CANCELED / 无正文才标 failed：拒绝与失败不污染
    // context（已实测），附 taskId 后继续冲刷队列。
    const salvagedText = String(result.text || "").trim();
    if (salvagedText && result.state !== "FAILED" && result.state !== "CANCELED") {
      scope.queue.shift();
      scope.retries = 0;
      scope.busyTaskId = null;
      persistScope(st, scope);
      emitActivity(st, { detailKind: "model_response_started", detail: `FAM reply salvaged without terminal state ${result.state} (task ${result.taskId || "?"})` });
      if (st.started && !st.stopping && !closing) {
        await deliverReply(st, scope, item, salvagedText);
      }
      st.chain = st.chain.then(() => flushScope(st, scope)).catch(() => {});
      return;
    }
    scope.queue.shift();
    scope.retries = 0;
    markDeliveryFailed(item.deliveryId, `fam_task_${result.state.toLowerCase()} task=${result.taskId || "?"}`);
    notifyDeliveryFailure(st, item, `fam_task_${result.state.toLowerCase()} task=${result.taskId || "?"}`);
    emitActivity(st, { detailKind: "computer_operation_failed", detail: `FAM task ${result.state} (task ${result.taskId || "?"})` });
    persistScope(st, scope);
    st.chain = st.chain.then(() => flushScope(st, scope)).catch(() => {});
  }

  // ---- 回复代发（文本协议 → /send 同语义落库 + fanout + 回执结算） ----

  async function sendAsAgent(st, target, content) {
    const channel = resolveTarget(db, target, { senderId: st.agentId });
    if (!channel) return { ok: false, code: "channel_not_found", target };
    try {
      assertChannelMember(db, channel.id, st.agentId);
    } catch {
      return { ok: false, code: "channel_membership_required", target };
    }
    const { message, duplicate } = appendMessage(db, {
      channelId: channel.id,
      senderId: st.agentId,
      senderType: "agent",
      content,
      threadId: channel.kind === "thread" ? channel.id : null,
      rootMessageId: channel.kind === "thread" ? channel.root_message_id : null,
      attachmentIds: [],
      idempotencyKey: null,
      awaitHuman: false,
    });
    if (!duplicate) {
      noteSend(st.agentId);
      await fanout(message);
      consumeResponded(st.agentId, channel.id, message.created_at);
    }
    return { ok: true, messageId: message.id };
  }

  // ---- 定时指令代建（方案 A：沙箱零出网，reminder 落正规表，到期由
  // reminderScheduler 的 system 回执经 hub.deliver → agent:deliver 主动唤醒） ----

  function handleReminderDirective(st, item, directive, parseError) {
    if (parseError || !directive || typeof directive !== "object" || Array.isArray(directive)) {
      emitActivity(st, { detailKind: "computer_operation_failed", detail: `FAM reminder directive rejected (${parseError || "invalid_directive"})` });
      return `⚠️ 定时指令解析失败（${parseError || "invalid_directive"}），未创建。指令块内必须是单个 JSON 对象。`;
    }
    const agent = getMemberById(db, st.agentId);
    const msgId = item.view?.message_id;
    if (!agent || !msgId) {
      return "⚠️ 定时提醒创建失败：缺少锚点消息或 agent 身份，未创建。";
    }
    try {
      const { reminder } = createReminder(db, agent, {
        title: directive.title,
        fireAt: directive.fireAt,
        delaySeconds: directive.delaySeconds,
        repeat: directive.repeat,
        tz: directive.tz,
        payload: directive.payload,
        msgId,
      });
      emitActivity(st, { detailKind: "model_response_started", detail: `Reminder scheduled: ${reminder.title} @ ${reminder.fireAt}` });
      const recurrence = reminder.recurrence ? `，重复 ${reminder.recurrence.description}` : "";
      return `⏰ 已创建定时提醒：「${reminder.title}」（id ${String(reminder.reminderId).slice(0, 8)}，触发时间 ${reminder.fireAt}${recurrence}）。到期时服务端会唤醒我执行。`;
    } catch (error) {
      emitActivity(st, { detailKind: "computer_operation_failed", detail: `FAM reminder directive rejected: ${error.message}`.slice(0, 500) });
      return `⚠️ 定时提醒创建失败：${error.message}。请调整参数后重新输出指令块。`;
    }
  }

  async function deliverReply(st, scope, item, text) {
    const fallbackTarget = sourceTarget(item.view);
    // 先处理定时指令块（原位替换为回执），再拆 target 协议块：
    // 回执随所在块归属目标频道，创建失败也不丢消息。
    const processed = applyReminderDirectives(text, (directive, parseError) =>
      handleReminderDirective(st, item, directive, parseError));
    const { blocks, remainder } = parseFamReply(processed);
    const sends = [];
    if (!blocks.length) {
      // 无协议块 → 整段发回来源（兜底，保证永远有回复）。
      sends.push({ target: fallbackTarget, content: String(processed ?? "").trim() });
    } else {
      for (const block of blocks) sends.push({ target: block.target, content: block.content });
      if (remainder) sends.push({ target: fallbackTarget, content: remainder });
    }
    for (const send of sends) {
      if (!send.content) continue;
      let outcome = await sendAsAgent(st, send.target, send.content);
      if (!outcome.ok) {
        // 非法 target / 非成员 → 正文兜底回来源 + 告警，不丢消息。
        emitActivity(st, { detailKind: "computer_operation_failed", detail: `FAM reply target invalid (${send.target}: ${outcome.code}), fallback to source` });
        if (send.target !== fallbackTarget) {
          outcome = await sendAsAgent(st, fallbackTarget, send.content);
        }
      }
      if (!outcome.ok) {
        emitActivity(st, { detailKind: "computer_operation_failed", detail: `FAM reply send failed (${send.target}: ${outcome.code})` });
      }
    }
  }

  // ---- 传输入口（daemonWs.sendToAgent 同步调用） ----

  function send(agentId, frame, member) {
    if (closing) return 0;
    const st = stateFor(agentId);
    if (frame.type === "agent:start") {
      // start/stop 同步发起，不排在 flush chain 后（在途任务可能永不终态，
      // 排队会把生命周期卡死）；并发安全由 epoch + started/stopping 拦截。
      st.chain = Promise.resolve();
      startAgent(st, member, frame).catch(() => {});
      return 1;
    }
    if (frame.type === "agent:stop") {
      stopAgent(st).catch(() => {});
      return 1;
    }
    if (frame.type === "agent:deliver") {
      if (!st.started) return 0;
      // 入队必须同步：若挂在 chain 上，在途任务未终态时新消息永远进不了队列。
      // chain 只串行化 flush；入队与 flush 的 await 间隙交错是安全的。
      enqueueDelivery(st, frame);
      return 1;
    }
    return 0;
  }

  function close() {
    closing = true;
    for (const st of states.values()) {
      st.started = false;
      for (const scope of st.scopes.values()) {
        if (scope.retryTimer) clearTimeout(scope.retryTimer);
        scope.retryTimer = null;
        stopWorkingFrames(scope);
      }
    }
  }

  return {
    computerId,
    send,
    close,
    isStarted(agentId) {
      return Boolean(states.get(agentId)?.started);
    },
    stateView(agentId) {
      const st = states.get(agentId);
      if (!st) return null;
      return {
        agentId,
        agentCode: st.agentCode,
        started: st.started,
        scopes: [...st.scopes.values()].map((scope) => ({
          scopeKey: scope.scopeKey,
          contextId: scope.contextId,
          busyTaskId: scope.busyTaskId,
          lastTaskId: scope.lastTaskId,
          queued: scope.queue.length,
          inflight: scope.inflight,
          retries: scope.retries,
          gwRetries: scope.gwRetries,
        })),
      };
    },
  };
}