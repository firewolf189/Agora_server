// 运行监督器：模型报错自动恢复。
//
// 动机（用户现场）：agent 运行时遇到模型 API 报错（如 400 data_inspection_failed
// 内容安全拦截），上报一帧 computer_operation_failed 后再无新帧，投递一直挂
// pending（“未消费 4 小时+”），没有任何自动恢复 → 人只能干等或手动重启。
//
// 本模块周期扫描 activity board 的 stalled/runtime-error 信号：当证据指向模型
// 报错、且该 agent 有待办投递，就自动重启一次（hub.restartAgent），并把恢复
// 过程写成活动帧（stalled_recovery / computer_restarted），让人在时间线里看到
// 「发生了什么、系统做了什么」。重启后 pending 投递由 startAgents→replayAgent
// 自动补发（与手动重启同一路径），内容校验类错误重发仍会失败，于是靠板上的
// stalled 信号再次出现来停止循环（类别非 retryable 时不再重启，转人工）。
//
// 安全边界：
// - 只有「最后具体动作是报错帧」且「无更新鲜的帧」才介入（否则是正常工作中）。
// - 每 agent 自动重启有冷却（默认 10 分钟）与每时段上限，防重启风暴。
// - retryable（quota/transient）：自动重启 + 频道说明；rejected/auth 重发无望，
//   不自动重启，但同样发频道说明（告诉人可以怎么行动），两种都有限流防刷。
// - 重启失败（机器离线/start 失败）不重试，交给既有断连宽限期机制。

import { getMemberById } from "./members.js";
import { ensureSystemMember, SYSTEM_SENDER_ID } from "./reminderScheduler.js";
import { appendMessage } from "./messages.js";
import { now } from "./db.js";
import { classifyModelEvidence, modelErrorRetryable } from "./modelErrors.js";

// stalled 信号里 detailKind 属于“运行时报错”的那一组（与 activityBoard 同源）。
const FAULT_KINDS = new Set([
  "computer_operation_failed",
  "runtime_error",
  "runtime_interrupted",
  "runtime_reconnecting",
]);

export const RUN_SUPERVISOR_DEFAULTS = {
  // 扫描周期
  scanMs: 15_000,
  // 同 agent 自动重启冷却
  restartCooldownMs: 10 * 60 * 1000,
  // 每 agent 每小时自动重启上限
  maxRestartsPerHour: 2,
  // 距报错帧多久内仍无新帧才算“卡住”（给正常重试留时间）
  stallGraceMs: 60_000,
  // 报错帧距今多久以内才值得介入（太旧的遗留卡顿交给人工，避免沉淀循环）
  stallFreshMs: 30 * 60 * 1000,
};

export function createRunSupervisor({
  db,
  hub,
  board,
  fanout,
  defaults = {},
} = {}) {
  const limits = { ...RUN_SUPERVISOR_DEFAULTS, ...defaults };
  let timer = null;
  let closed = false;
  // agentId -> { lastRestartAt, hourBucket, count }
  const restartLedger = new Map();
  // agentId -> { lastNotifyAt }：频道说明的限流账本（与重启账本分离，
  // 这样 rejected/auth 类不重启但照样能按冷却节奏提醒，不会刷屏）。
  const notifyLedger = new Map();

  function hourKey(ms) {
    return Math.floor(ms / 3_600_000);
  }

  function canRestart(agentId, nowMs) {
    const entry = restartLedger.get(agentId);
    if (!entry) return true;
    if (nowMs - entry.lastRestartAt < limits.restartCooldownMs) return false;
    if (hourKey(nowMs) !== entry.hourBucket) {
      entry.hourBucket = hourKey(nowMs);
      entry.count = 0;
    }
    return entry.count < limits.maxRestartsPerHour;
  }

  function noteRestart(agentId, nowMs) {
    const entry = restartLedger.get(agentId) || {
      lastRestartAt: 0,
      hourBucket: hourKey(nowMs),
      count: 0,
    };
    entry.lastRestartAt = nowMs;
    entry.hourBucket = hourKey(nowMs);
    entry.count += 1;
    restartLedger.set(agentId, entry);
  }

  // 恢复动作要落成可观察的活动帧，让人在时间线看到系统做了什么。
  // retryable 路径：先 stalled_recovery（表示正在恢复），重启成功后
  // 再 computer_restarted（NEUTRAL_KINDS，展示为已重启）。失败不冒报成功。
  function emitRecoveryFrames(agentId, detail) {
    const nowAt = Date.now();
    hub.emitActivity?.(agentId, {
      observedAtMs: nowAt,
      detailKind: "stalled_recovery",
      detail,
      activityKind: "busy",
      isHeartbeat: false,
      entries: [],
    });
  }

  function emitRestartedFrame(agentId) {
    hub.emitActivity?.(agentId, {
      observedAtMs: Date.now(),
      detailKind: "computer_restarted",
      detail: "Auto-restarted after a model-API error",
      activityKind: "online",
      isHeartbeat: false,
      entries: [],
    });
  }

  // 在 agent 有待办投递的频道里发一条系统说明，让等待的人知道发生了什么。
  async function notifyChannels(member, channels, text) {
    if (!channels.length) return;
    ensureSystemMember(db);
    for (const channelId of channels) {
      try {
        const { message } = appendMessage(db, {
          channelId,
          senderId: SYSTEM_SENDER_ID,
          senderType: "system",
          content: text,
          mentionIds: [],
          threadId: null,
          rootMessageId: null,
        });
        if (message && fanout) fanout(message).catch(() => {});
      } catch {
        // 单频道通知失败不影响主流程
      }
    }
  }

  // 一次扫描：找到“模型报错后卡住且有投递”的 agent，逐个重启。
  async function scan() {
    if (closed) return;
    let snapshot = null;
    try {
      snapshot = board.snapshot();
    } catch {
      return;
    }
    const nowMs = Date.now();
    const agents = snapshot.agents || [];
    for (const agent of agents) {
      try {
        await maybeRecover(agent, nowMs);
      } catch {
        // 单 agent 恢复失败不阻塞整轮扫描
      }
    }
  }

  async function maybeRecover(agent, nowMs) {
    const stalled = (agent.signals || []).find(
      (signal) => signal.kind === "stalled"
        && !signal.suppressed
        && FAULT_KINDS.has(signal.metrics?.detailKind),
    );
    if (!stalled) return;
    // 报错帧距今过久（> stallFreshMs）不再自动介入，避免沉淀卡顿反复触发。
    if (stalled.ageMs == null || stalled.ageMs > limits.stallFreshMs) return;
    // 卡住判定：报错后 stallGraceMs 内无更新鲜的帧。
    if (stalled.ageMs < limits.stallGraceMs) return;

    const detail = String(stalled.metrics?.detail || "");
    const classification = classifyModelEvidence(detail, agent.activity?.detail || "");
    if (classification.category === "model_unknown") return;

    const member = getMemberById(db, agent.id);
    if (!member || member.kind !== "agent") return;

    // 属于哪个频道：只给有待办投递的频道发说明。
    const channels = [...new Set((agent.backlog?.byChannel || []).map((bucket) => bucket.channelId))];
    const display = agent.displayName || agent.name || "agent";
    const hint = hintFor(classification.category);
    const retryable = modelErrorRetryable(classification.category);

    if (retryable) {
      // 可重试类：限流后自动重启并告知。
      if (!canRestart(agent.id, nowMs)) return;
      if (!hub.restartAgent) return;
      noteRestart(agent.id, nowMs);
      emitRecoveryFrames(agent.id, `Model error (${classification.category}); auto-restarting ${display}`);
      const result = await hub.restartAgent(member).catch((error) => ({ ok: false, error: String(error?.message || error) }));
      const restarted = Boolean(result?.sent);
      if (restarted) emitRestartedFrame(agent.id);
      await notifyChannels(member, channels,
        restarted
          ? `⚠️ @${display} 遇到模型调用报错（${hint}），已自动重启并重新投递。如果同一任务再次卡住，请调整表述后重发，或直接 @我 说明。`
          : `⚠️ @${display} 遇到模型调用报错（${hint}），尝试自动重启失败（${result?.error || "机器不可达"}），请人工重启或稍后再试。`);
      return;
    }

    // 不可重试类（内容安全/鉴权）：同样限流提醒，但不自动重启（重发同内容必再失败）。
    const lastNotify = notifyLedger.get(agent.id)?.lastNotifyAt || 0;
    if (nowMs - lastNotify < limits.restartCooldownMs) return;
    notifyLedger.set(agent.id, { lastNotifyAt: nowMs });
    await notifyChannels(member, channels,
      `⚠️ @${display} 遇到模型调用报错（${hint}）。系统没有自动重试——重发相同内容仍会失败。请调整表述后重发，或直接 @我 说明。`);
  }

  function hintFor(category) {
    const hints = {
      model_rejected: "内容安全拦截",
      model_auth: "模型鉴权失败",
      model_quota: "模型配额不足或触发限流",
      model_transient: "模型服务瞬时故障",
    };
    return hints[category] || "模型服务异常";
  }

  return {
    start() {
      if (timer) return;
      closed = false;
      const tick = () => {
        timer = null;
        if (closed) return;
        scan().catch(() => {});
        timer = setTimeout(tick, limits.scanMs);
        timer.unref?.();
      };
      timer = setTimeout(tick, limits.scanMs);
      timer.unref?.();
    },
    stop() {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    scan,
    canRestart,
    noteRestart,
  };
}