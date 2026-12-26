import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { getChannelById, listChannelMembers } from "./channels.js";
import { computerByCredential, computerView, getComputerById, listComputers } from "./computers.js";
import { config } from "./config.js";
import { now, withTransaction } from "./db.js";
import { uuid } from "./ids.js";
import { getMessageById, threadReplyCount, toAgentEnvelope, toHumanMessage } from "./messages.js";
import { bearer, getMemberById, listMembers, setAgentStatus } from "./members.js";
import { mentionIdsFromMessage, parseMentions } from "./mentions.js";
import { acknowledgedReminderSources, pendingReminderAppItems } from "./reminders.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
// Roughly four out of five daemon frames are transport envelope (thinking,
// model response, tool_end, heartbeat). The window has to be wide enough that a
// useful number of *real* actions survives it, otherwise the action timeline
// shows three commands and calls it a session.
const ACTIVITY_LOG_LIMIT = 400;
const ACTIVITY_SNAPSHOT_LIMIT = 240;

function wsAccept(key) {
  return crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
}

function encodeFrame(text) {
  const payload = Buffer.from(text, "utf8");
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[1] = payload.length;
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  header[0] = 0x81;
  return Buffer.concat([header, payload]);
}

function encodeControl(opcode, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(2);
  header[0] = 0x80 | opcode;
  header[1] = payload.length;
  return Buffer.concat([header, payload]);
}

function makeParser(onEvent) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskOffset = offset;
      const dataOffset = offset + (masked ? 4 : 0);
      if (buffer.length < dataOffset + length) return;
      const payload = Buffer.from(buffer.subarray(dataOffset, dataOffset + length));
      if (masked) {
        const mask = buffer.subarray(maskOffset, maskOffset + 4);
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
      }
      buffer = buffer.subarray(dataOffset + length);
      if (opcode === 0x8) {
        onEvent({ kind: "close" });
        return;
      }
      if (opcode === 0x9) {
        onEvent({ kind: "ping" });
        continue;
      }
      if (opcode === 0xa) {
        onEvent({ kind: "pong" });
        continue;
      }
      if (opcode === 0x1) {
        const raw = payload.toString("utf8");
        try {
          onEvent({ kind: "message", message: JSON.parse(raw) });
        } catch {
          onEvent({ kind: "badjson", raw });
        }
      }
    }
  };
}

export function createDaemonHub({
  db,
  publicUrl,
  fanoutMode = config.fanoutMode,
  maxAgentHops = config.maxAgentHops,
  modelDetectionTimeoutMs = 8_000,
  upgradeTimeoutMs = 120_000,
  disconnectGraceMs = 120_000,
  cloud = null,
  fam = null,
}) {
  const daemons = new Set();
  const agentDaemons = new Map();
  // 断连宽限：WS 断开不立即判停 agent。休眠/断网引起的短暂断连（几十秒到
  // 一两分钟）内保持原运行态，等重连 ready 对账；超时仍未绑回才判离线。
  const disconnectGrace = new Map();
  const pending = new Map();
  const modelRequests = new Map();
  const upgradeRequests = new Map();
  const runtimes = new Map();
  const inbound = [];
  const events = new EventEmitter();
  let closing = false;

  function machineConnections(machineId) {
    return [...daemons].filter((daemon) => daemon.machineId === machineId);
  }

  function machineView(computer) {
    if (cloud && computer.id === cloud.computerId) {
      return computerView(computer, { online: true, ready: true });
    }
    if (fam && computer.id === fam.computerId) {
      return computerView(computer, { online: true, ready: true });
    }
    const connections = machineConnections(computer.id);
    const readyDaemon = connections.find((daemon) => daemon.ready);
    return {
      ...computerView(computer, {
        online: connections.length > 0,
        ready: Boolean(readyDaemon),
      }),
      // daemon 上报的权威运行集，供 /api/debug/operations 诊断状态脱节。
      runningAgents: readyDaemon ? [...readyDaemon.runningAgents] : [],
    };
  }

  function emitMachineStatus(machineId) {
    const computer = getComputerById(db, machineId);
    if (computer) events.emit("machine.status", machineView(computer));
  }

  function modelError(machineId, runtime, error, requestId = null) {
    return {
      machineId,
      runtime,
      requestId,
      outcome: { kind: "error", retryable: true },
      models: [],
      default: null,
      error,
    };
  }

  function settleModelRequest(key, result) {
    const request = modelRequests.get(key);
    if (!request) return false;
    clearTimeout(request.timer);
    modelRequests.delete(key);
    request.resolve(result);
    return true;
  }

  function detectRuntimeModels(machineId, runtime) {
    if (cloud && machineId === cloud.computerId) {
      const modelId = config.cloudAgent.model || "default";
      return Promise.resolve({
        machineId,
        runtime,
        requestId: null,
        outcome: { kind: "live", retryable: false },
        models: [{ id: modelId, label: "Devix 默认模型", default: true }],
        default: modelId,
      });
    }
    if (fam && machineId === fam.computerId) {
      const modelId = config.fam.agentCode || "default";
      return Promise.resolve({
        machineId,
        runtime,
        requestId: null,
        outcome: { kind: "live", retryable: false },
        models: [{ id: modelId, label: "FAM 托管 agent", default: true }],
        default: modelId,
      });
    }
    const entry = machineConnections(machineId).find((daemon) => daemon.ready)
      || machineConnections(machineId).at(-1);
    if (!entry || closing) return Promise.resolve(modelError(machineId, runtime, "machine_offline"));
    const requestId = uuid();
    const key = `${machineId}:${requestId}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        settleModelRequest(key, modelError(machineId, runtime, "model_detection_timeout", requestId));
      }, modelDetectionTimeoutMs);
      timer.unref();
      modelRequests.set(key, { entry, requestId, runtime, resolve, timer });
      const sent = sendFrame(entry, { type: "machine:runtime_models:detect", requestId, runtime });
      if (!sent) settleModelRequest(key, modelError(machineId, runtime, "machine_offline", requestId));
    });
  }

  function runtimeModelsResult(entry, frame) {
    const requestId = typeof frame.requestId === "string" ? frame.requestId : "";
    const key = `${entry.machineId}:${requestId}`;
    const request = modelRequests.get(key);
    if (!request) return;
    const source = frame.outcome?.value && typeof frame.outcome.value === "object"
      ? frame.outcome.value
      : frame;
    const models = (Array.isArray(source.models) ? source.models : [])
      .filter((model) => model && typeof model.id === "string" && model.id.trim())
      .slice(0, 500)
      .map((model) => ({
        id: model.id.trim(),
        label: typeof model.label === "string" && model.label.trim() ? model.label.trim() : model.id.trim(),
        default: Boolean(model.default),
        ...(typeof model.verified === "string" ? { verified: model.verified } : {}),
      }));
    const rawKind = typeof frame.outcome?.kind === "string" ? frame.outcome.kind : "error";
    const kind = rawKind === "live" && models.length === 0 ? "no_models" : rawKind;
    const defaultModel = typeof source.default === "string" && source.default.trim()
      ? source.default.trim()
      : models.find((model) => model.default)?.id || null;
    settleModelRequest(key, {
      machineId: entry.machineId,
      runtime: request.runtime,
      requestId,
      outcome: {
        kind: ["live", "no_models", "missing_config", "unsupported", "error"].includes(kind) ? kind : "error",
        retryable: kind === "error",
      },
      models,
      default: defaultModel,
      ...(typeof frame.error === "string" ? { error: frame.error.slice(0, 500) } : {}),
    });
  }

  // ---- Web 一键升级中继：computer:upgrade 请求 → progress/done 回执 ----
  // 与 detectRuntimeModels 同构：requestId 幂等、超时/断连即结算，
  // 进度与终态经 events("machine.upgrade") 转发 SSE。daemon 升级成功后
  // 会自重启并重新 ready，daemon_version 由 ready 帧自动刷新。
  function upgradeError(machineId, error, requestId = null) {
    return { machineId, requestId, ok: false, error };
  }

  function settleUpgradeRequest(key, result) {
    const request = upgradeRequests.get(key);
    if (!request) return false;
    clearTimeout(request.timer);
    upgradeRequests.delete(key);
    noteUpgradeStatus(result.machineId, {
      phase: "done",
      ok: result.ok === true,
      error: result.error || null,
      newVersion: result.newVersion || null,
      requestId: result.requestId || null,
    });
    request.resolve(result);
    return true;
  }

  // 每台机器最近一次升级的生命周期快照（在途进度 + 终态），经 computers API
  // 透出供 Web 进页回填——升级状态不再只存前端内存（跳页即失、无法判断成败）。
  const upgradeStatus = new Map();
  function noteUpgradeStatus(machineId, patch) {
    if (!machineId) return;
    const prior = upgradeStatus.get(machineId) || {};
    upgradeStatus.set(machineId, {
      ...prior,
      ...patch,
      startedAt: patch.startedAt || prior.startedAt || now(),
      updatedAt: now(),
    });
  }

  function requestComputerUpgrade(machineId, targetVersion = null) {
    const entry = machineConnections(machineId).find((daemon) => daemon.ready)
      || machineConnections(machineId).at(-1);
    if (!entry || closing) {
      const result = upgradeError(machineId, "machine_offline");
      noteUpgradeStatus(machineId, { phase: "done", ok: false, error: "machine_offline", requestId: null });
      events.emit("machine.upgrade", { ...result, phase: "done" });
      return Promise.resolve(result);
    }
    const requestId = uuid();
    const key = `${machineId}:${requestId}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const result = upgradeError(machineId, "upgrade_timeout", requestId);
        if (settleUpgradeRequest(key, result)) events.emit("machine.upgrade", { ...result, phase: "done" });
      }, upgradeTimeoutMs);
      timer.unref();
      upgradeRequests.set(key, { entry, requestId, resolve, timer, targetVersion });
      // operationId 复用 requestId：daemon 侧按 operationId 幂等去重。
      const sent = sendFrame(entry, { type: "computer:upgrade", requestId, operationId: requestId });
      if (!sent) {
        const result = upgradeError(machineId, "machine_offline", requestId);
        if (settleUpgradeRequest(key, result)) events.emit("machine.upgrade", { ...result, phase: "done" });
      } else {
        noteUpgradeStatus(machineId, { phase: "progress", stage: "requested", requestId, version: null, ok: null, error: null });
        // 版本证据结算（派发时）：机器当前版本已 >= 目标（原地升级/已是最新），
        // 无需等客户端回执——老客户端可能根本没有回传链路，干等只会 600s 超时。
        const currentVersion = db.prepare("SELECT daemon_version FROM computer WHERE id=?").get(machineId)?.daemon_version;
        if (semverAtLeast(currentVersion, targetVersion)) {
          const result = { machineId, requestId, ok: true, newVersion: currentVersion };
          if (settleUpgradeRequest(key, result)) events.emit("machine.upgrade", { ...result, phase: "done" });
        }
      }
    });
  }

  // 纯数字 semver 比较：a >= b（缺位补 0；非字符串视为无证据）。
  function semverAtLeast(a, b) {
    if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
    const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
    const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
    }
    return true;
  }

  // 版本证据结算（重连时）：升级自重启后 ready 帧的 daemonVersion 已 >= 目标，
  // 即升级确已生效的最强证据，直接结算在途请求；不依赖客户端 reconcile 补报
  // （老客户端无补报、CLI 来源操作无 originServerId 等都会使补报缺席）。
  function settleUpgradesByVersionEvidence(machineId, daemonVersion) {
    if (!daemonVersion) return;
    for (const [key, request] of upgradeRequests) {
      if (request.entry.machineId !== machineId) continue;
      if (!semverAtLeast(daemonVersion, request.targetVersion)) continue;
      const result = { machineId, requestId: request.requestId, ok: true, newVersion: daemonVersion };
      if (settleUpgradeRequest(key, result)) events.emit("machine.upgrade", { ...result, phase: "done" });
    }
  }

  function computerUpgradeProgress(entry, frame) {
    const progress = {
      machineId: entry.machineId,
      requestId: typeof frame.requestId === "string" ? frame.requestId : null,
      phase: "progress",
      stage: typeof frame.stage === "string" ? frame.stage : null,
      version: typeof frame.version === "string" ? frame.version : null,
      downloaded: Number.isFinite(frame.downloaded) ? frame.downloaded : null,
      total: Number.isFinite(frame.total) ? frame.total : null,
    };
    noteUpgradeStatus(entry.machineId, progress);
    events.emit("machine.upgrade", progress);
  }

  function computerUpgradeDone(entry, frame) {
    const requestId = typeof frame.requestId === "string" ? frame.requestId : "";
    const newVersion = typeof frame.newVersion === "string" ? frame.newVersion : null;
    const result = {
      machineId: entry.machineId,
      requestId: requestId || null,
      ok: frame.ok === true,
      error: typeof frame.error === "string" ? frame.error.slice(0, 500) : null,
      ...(newVersion ? { newVersion } : {}),
    };
    // 已结算（超时/断连）的迟到回执不再重复广播。reconcile 回执（daemon 升级自重启
    // 重连后补报）携带 newVersion，且 requestId 是客户端 operation id —— 服务端并无
    // 对应在途请求（原请求早已在断连时结算），故须凭 newVersion 识别并广播，否则 Web
    // 永远收不到「已升级」确认。正常 Web 流程 done 帧不带 newVersion，去重逻辑不受影响。
    const settled = requestId ? settleUpgradeRequest(`${entry.machineId}:${requestId}`, result) : false;
    if (settled || !requestId || newVersion) {
      // reconcile 补报（无在途请求）也要落终态快照，供 Web 进页回填「已升级」。
      if (!settled) {
        noteUpgradeStatus(entry.machineId, {
          phase: "done",
          ok: result.ok,
          error: result.error,
          newVersion: result.newVersion || null,
          requestId: result.requestId,
        });
      }
      // reconcile 成功时顺手结算该机器全部在途请求（含 restarting 挂起态）：
      // 否则迟到的 upgrade_timeout 会把成功快照覆盖成失败。
      if (newVersion && result.ok) {
        for (const [key, request] of upgradeRequests) {
          if (request.entry.machineId === entry.machineId) {
            settleUpgradeRequest(key, { ...result, requestId: request.requestId });
          }
        }
      }
      events.emit("machine.upgrade", { ...result, phase: "done" });
    }
  }

  function updateAgentState(agentId, started, reason = null) {
    const runtime = runtimeFor(agentId);
    if (started && !runtime.started) runtime.startedAt = now();
    if (!started) runtime.startedAt = null;
    runtime.started = started;
    const status = started ? "active" : "inactive";
    setAgentStatus(db, agentId, status);
    events.emit("agent.status", { agentId, status, reason });
  }

  function clearDisconnectGrace(agentId) {
    const timer = disconnectGrace.get(agentId);
    if (timer) {
      clearTimeout(timer);
      disconnectGrace.delete(agentId);
    }
  }

  // 宽限到期仍未绑回任何连接才判停。若此时机器已有别的 ready 连接（重连了
  // 但运行集不含该 agent），按真实 stopped 判，不再挂 machine_disconnected。
  function scheduleDisconnectGrace(agentId) {
    if (disconnectGrace.has(agentId)) return;
    const timer = setTimeout(() => {
      disconnectGrace.delete(agentId);
      if (closing || agentDaemons.has(agentId)) return;
      const member = getMemberById(db, agentId);
      const machineOnline = Boolean(member?.computer_id)
        && machineConnections(member.computer_id).some((daemon) => daemon.ready);
      updateAgentState(agentId, false, machineOnline ? null : "machine_disconnected");
    }, disconnectGraceMs);
    timer.unref();
    disconnectGrace.set(agentId, timer);
  }

  function runtimeFor(agentId) {
    if (!runtimes.has(agentId)) {
      runtimes.set(agentId, {
        started: false,
        sends: 0,
        lastSeenSeq: 0,
        lastSeenMsgId: null,
        sessionId: null,
        activity: null,
        // Objective run-state evidence for the activity board. The log keeps the
        // raw daemon frames (including tool entries) so "what is it actually
        // doing right now" can be derived without any agent self-reporting.
        activityLog: [],
        startedAt: null,
        lastActivityAt: null,
        lastOutputAt: null,
        lastOutputMsgId: null,
      });
    }
    return runtimes.get(agentId);
  }

  function noteActivity(agentId, frame) {
    const runtime = runtimeFor(agentId);
    runtime.activity = frame;
    const observedAt = Number(frame?.observedAtMs);
    runtime.lastActivityAt = Number.isFinite(observedAt) && observedAt > 0
      ? new Date(observedAt).toISOString()
      : now();
    const previous = runtime.activityLog.at(-1);
    const duplicate = previous
      && Number(previous.clientSeq) === Number(frame?.clientSeq)
      && (previous.launchId || null) === (frame?.launchId || null);
    if (!duplicate) {
      runtime.activityLog.push(frame);
      if (runtime.activityLog.length > ACTIVITY_LOG_LIMIT) {
        runtime.activityLog.splice(0, runtime.activityLog.length - ACTIVITY_LOG_LIMIT);
      }
    }
  }

  function noteOutput(agentId, message) {
    const runtime = runtimeFor(agentId);
    const createdAt = message?.created_at || now();
    if (!runtime.lastOutputAt || createdAt > runtime.lastOutputAt) {
      runtime.lastOutputAt = createdAt;
      runtime.lastOutputMsgId = message?.id || runtime.lastOutputMsgId;
    }
  }

  function queueFor(agentId) {
    if (!pending.has(agentId)) pending.set(agentId, []);
    return pending.get(agentId);
  }

  function channelIncludes(agentId, channelId) {
    return Boolean(db.prepare(
      "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
    ).get(channelId, agentId));
  }

  function visibleQueue(agentId) {
    const queue = queueFor(agentId);
    const visible = [];
    for (const entry of queue) {
      if (channelIncludes(agentId, entry.channelId)) {
        visible.push(entry);
      } else {
        db.prepare(
          "UPDATE delivery SET state='failed',inbox_state='drained',last_error='channel_membership_required',updated_at=? WHERE id=?",
        ).run(now(), entry.deliveryId);
      }
    }
    if (visible.length !== queue.length) queue.splice(0, queue.length, ...visible);
    return queue;
  }

  function broadcast(frame) {
    let sent = 0;
    for (const daemon of daemons) {
      try {
        daemon.send(frame);
        sent += 1;
      } catch {}
    }
    return sent;
  }

  function ownedMember(entry, agentId) {
    const member = getMemberById(db, agentId);
    return member?.kind === "agent" && member.computer_id === entry.machineId ? member : null;
  }

  function bindAgent(entry, agentId) {
    if (!ownedMember(entry, agentId)) return false;
    clearDisconnectGrace(agentId);
    const previous = agentDaemons.get(agentId);
    if (previous && previous !== entry) previous.agentIds.delete(agentId);
    agentDaemons.set(agentId, entry);
    entry.agentIds.add(agentId);
    return true;
  }

  function sendFrame(entry, frame) {
    try {
      entry.send(frame);
      if (frame.type === "agent:deliver") entry.sentDeliveries.add(frame.deliveryId);
      return 1;
    } catch {
      return 0;
    }
  }

  function sendToAgent(agentId, frame) {
    const member = getMemberById(db, agentId);
    if (member?.kind !== "agent" || !member.computer_id) return 0;
    if (cloud && member.computer_id === cloud.computerId) return cloud.send(agentId, frame, member);
    if (fam && member.computer_id === fam.computerId) return fam.send(agentId, frame, member);
    let daemon = agentDaemons.get(agentId);
    if (daemon && (!daemons.has(daemon) || daemon.machineId !== member.computer_id)) {
      agentDaemons.delete(agentId);
      daemon = null;
    }
    if (!daemon) {
      const candidates = machineConnections(member.computer_id);
      daemon = candidates.find((candidate) => candidate.ready) || candidates.at(-1) || null;
    }
    if (!daemon) return 0;
    const sent = sendFrame(daemon, frame);
    if (sent && (frame.type === "agent:start" || frame.type === "agent:deliver")) {
      bindAgent(daemon, agentId);
    }
    return sent;
  }

  function startAgents(targets, overrides = {}, { strict = false } = {}) {
    let sent = 0;
    const results = [];
    for (const member of targets) {
      const frame = {
        type: "agent:start",
        agentId: member.id,
        launchId: uuid(),
        config: {
          runtime: member.runtime,
          model: member.model === "default" ? undefined : member.model,
          sessionId: runtimeFor(member.id).sessionId,
          serverUrl: publicUrl,
          agentCredentialKey: member.credential_key,
          name: member.name,
          displayName: member.display_name || member.name,
          ...overrides,
          description: member.description || undefined,
        },
      };
      const delivered = sendToAgent(member.id, frame);
      sent += delivered;
      if (delivered || !strict) updateAgentState(member.id, true);
      // agent:start 送达即 bind 并乐观置 started=true，agent 首个 active 状态帧到达时
      // 「首绑/刚启动」补偿（justStarted）恒不成立；而 daemon 重连的 ready 补发只覆盖
      // 当时已在跑的 agent。服务端发起的 start 必须在这里自行补发积压 inbox，否则
      // daemon 离线窗口落库的投递永远卡在 pending。daemon 侧有 start 期间 deliver
      // 缓冲（coreStartPendingDeliveries），start 后立即补发不会丢。
      if (delivered) {
        const daemon = agentDaemons.get(member.id);
        if (daemon) replayAgent(daemon, member.id);
      }
      results.push({
        agentId: member.id,
        agentName: member.display_name || member.name,
        sent: delivered > 0,
      });
    }
    return { sent, agents: targets.map((member) => member.name), results };
  }

  function stopAgents(targets, { strict = false } = {}) {
    let sent = 0;
    const results = [];
    for (const member of targets) {
      const delivered = sendToAgent(member.id, { type: "agent:stop", agentId: member.id });
      sent += delivered;
      if (delivered || !strict) updateAgentState(member.id, false);
      // 运行集校验：daemon 在线（帧已送达）但其权威运行集不含该 agent，说明它本就没在跑
      // （daemon 无进程会静默 return 不发回执）。标记 alreadyStopped 让上层立即结算，避免干等超时。
      const daemon = agentDaemons.get(member.id)
        || machineConnections(member.computer_id).find((candidate) => candidate.ready);
      const alreadyStopped = delivered > 0 && Boolean(daemon) && !daemon.runningAgents.has(member.id);
      results.push({
        agentId: member.id,
        agentName: member.display_name || member.name,
        sent: delivered > 0,
        alreadyStopped,
      });
    }
    return { sent, agents: targets.map((member) => member.name), results };
  }

  function deliver(message, recipients, {
    mention = { all: false, names: [], ids: [], unknown: [] },
    routeReason = "direct",
    routeDetail = null,
    routeDecisionId = null,
  } = {}) {
    const mentionedIds = new Set(mention.ids);
    const deliveries = [];
    for (const recipient of recipients) {
      if (
        recipient.id === message.sender_id
        || recipient.kind !== "agent"
        || !channelIncludes(recipient.id, message.channel_id)
      ) continue;
      const timestamp = now();
      const delivery = withTransaction(db, () => {
        const cursor = db.prepare(
          "UPDATE member SET delivery_seq=delivery_seq+1 WHERE id=? RETURNING delivery_seq",
        ).get(recipient.id);
        const id = uuid();
        db.prepare(
          `INSERT INTO delivery
            (id,message_id,agent_id,seq,state,inbox_state,attempts,route_reason,route_detail,route_decision_id,created_at,updated_at)
           VALUES (?,?,?,?, 'pending', 'pending', 0, ?, ?, ?, ?, ?)`,
        ).run(id, message.id, recipient.id, cursor.delivery_seq, routeReason, routeDetail, routeDecisionId, timestamp, timestamp);
        return { id, seq: Number(cursor.delivery_seq) };
      });
      const view = {
        ...toAgentEnvelope(db, message, recipient.id),
        mentioned: mention.all || mentionedIds.has(recipient.id),
        mentions: [...mention.names],
        mentioned_ids: [...mention.ids],
        non_member_mentions: [...(mention.nonMemberMentions || mention.unknown)],
      };
      queueFor(recipient.id).push({
        deliveryId: delivery.id,
        seq: delivery.seq,
        channelId: message.channel_id,
        view,
      });
      const frame = {
        type: "agent:deliver",
        agentId: recipient.id,
        seq: delivery.seq,
        deliveryId: delivery.id,
        message: view,
      };
      const sent = sendToAgent(recipient.id, frame);
      db.prepare(
        `UPDATE delivery SET state=?,attempts=attempts+?,updated_at=? WHERE id=?`,
      ).run(sent ? "delivered" : "pending", sent ? 1 : 0, now(), delivery.id);
      const result = {
        agentId: recipient.id,
        agentName: recipient.display_name || recipient.name,
        deliveryId: delivery.id,
        deliverySeq: delivery.seq,
        messageSeq: Number(message.seq),
        mentioned: view.mentioned,
        routeReason,
        routeDetail,
        routeDecisionId,
        automatic: ["auto", "conversation_owner", "jev_expert", "jev_owner", "channel_default", "sole_available"].includes(routeReason),
        sent: sent > 0,
      };
      deliveries.push(result);
      events.emit("delivery", result);
    }
    return deliveries;
  }

  function persistedDelivery(agentId, row) {
    const message = getMessageById(db, row.message_id);
    if (!message) return null;
    if (!channelIncludes(agentId, message.channel_id)) {
      db.prepare(
        "UPDATE delivery SET state='failed',inbox_state='drained',last_error='channel_membership_required',updated_at=? WHERE id=?",
      ).run(now(), row.id);
      return null;
    }
    const mention = parseMentions(
      message.content,
      listChannelMembers(db, message.channel_id),
      mentionIdsFromMessage(message),
    );
    return {
      deliveryId: row.id,
      seq: Number(row.seq),
      channelId: message.channel_id,
      view: {
        ...toAgentEnvelope(db, message, agentId),
        mentioned: mention.all || mention.ids.includes(agentId),
        mentions: [...mention.names],
        mentioned_ids: [...mention.ids],
        non_member_mentions: [...(mention.nonMemberMentions || mention.unknown)],
      },
    };
  }

  function replayAgent(entry, agentId) {
    // Anything the agent has not consumed from its inbox must come back, even if
    // the daemon already acked the transport frame: ack only proves receipt, not
    // that the agent ever read the message. Filtering on transport state used to
    // strand acked-but-undrained work forever.
    const rows = db.prepare(
      `SELECT * FROM delivery
       WHERE agent_id=? AND inbox_state='pending' AND state<>'failed' ORDER BY seq`,
    ).all(agentId);
    const queue = queueFor(agentId);
    for (const row of rows) {
      const item = persistedDelivery(agentId, row);
      if (!item) continue;
      if (row.inbox_state === "pending" && !queue.some((queued) => queued.deliveryId === item.deliveryId)) {
        queue.push(item);
        queue.sort((left, right) => left.seq - right.seq);
      }
      if (entry.sentDeliveries.has(item.deliveryId)) continue;
      const frame = {
        type: "agent:deliver",
        agentId,
        seq: item.seq,
        deliveryId: item.deliveryId,
        message: item.view,
      };
      if (!sendFrame(entry, frame)) continue;
      db.prepare(
        "UPDATE delivery SET state='delivered',attempts=attempts+1,updated_at=? WHERE id=?",
      ).run(now(), item.deliveryId);
      events.emit("delivery", {
        agentId,
        deliveryId: item.deliveryId,
        deliverySeq: item.seq,
        messageSeq: Number(item.view.seq),
        replay: true,
        sent: true,
      });
    }
  }

  // Only GET /events used to clear inbox_state, and the live runtimes never call
  // it: they wake from the stdin inbox, read /history and answer with /send. Every
  // delivery therefore stayed 'pending' forever, so the board kept reporting owed
  // receipts for work the agent had already read and answered. These hooks record
  // consumption where it actually happens, using evidence rather than assumption.
  function drainDelivery(agentId, deliveryId) {
    const queue = queueFor(agentId);
    const index = queue.findIndex((entry) => entry.deliveryId === deliveryId);
    if (index >= 0) queue.splice(index, 1);
    db.prepare(
      "UPDATE delivery SET inbox_state='drained',updated_at=? WHERE id=? AND inbox_state='pending'",
    ).run(now(), deliveryId);
  }

  function pendingRows(agentId) {
    return db.prepare(
      `SELECT d.id, d.message_id, m.channel_id, m.created_at
         FROM delivery d JOIN message m ON m.id = d.message_id
        WHERE d.agent_id=? AND d.inbox_state='pending' AND d.state<>'failed'`,
    ).all(agentId);
  }

  // The agent literally received these messages in a history page it asked for.
  function consumeRead(agentId, messageIds) {
    const seen = new Set((messageIds || []).filter(Boolean));
    if (!seen.size) return 0;
    let drained = 0;
    for (const row of pendingRows(agentId)) {
      if (!seen.has(row.message_id)) continue;
      drainDelivery(agentId, row.id);
      drained += 1;
    }
    return drained;
  }

  // A reply settles everything delivered in the same channel before it — and,
  // down-family, everything delivered in that channel's child threads: humans
  // and agents alike answer in the parent channel without opening the thread,
  // and demanding a thread-local reply stranded real work as permanently owed. The
  // reverse stays strict on purpose: a thread reply must not mask a different
  // question still owed in the parent channel. Anything newer stays owed.
  function parentChannelId(channelId) {
    return db.prepare("SELECT parent_channel_id FROM channel WHERE id=?").get(channelId)?.parent_channel_id || null;
  }

  function consumeResponded(agentId, channelId, createdAt) {
    let drained = 0;
    for (const row of pendingRows(agentId)) {
      if (row.created_at > createdAt) continue;
      if (row.channel_id !== channelId && parentChannelId(row.channel_id) !== channelId) continue;
      drainDelivery(agentId, row.id);
      drained += 1;
    }
    return drained;
  }

  // Repairs deliveries stranded by the missing hooks: the agent already answered
  // in that channel (or its parent) afterwards, so nothing is owed any more.
  // Idempotent.
  function reconcileInbox() {
    const rows = db.prepare(
      `SELECT d.id, d.agent_id FROM delivery d
         JOIN message m ON m.id = d.message_id
        WHERE d.inbox_state='pending' AND d.state<>'failed'
          AND EXISTS (
            SELECT 1 FROM message r
             WHERE (r.channel_id = m.channel_id
                    OR r.channel_id = (SELECT c.parent_channel_id FROM channel c WHERE c.id = m.channel_id))
               AND r.sender_id = d.agent_id
               AND r.sender_type = 'agent'
               AND r.created_at > m.created_at
          )`,
    ).all();
    for (const row of rows) drainDelivery(row.agent_id, row.id);
    return rows.length;
  }

  function drainEvents(agent) {
    const batch = visibleQueue(agent.id).splice(0);
    const runtime = runtimeFor(agent.id);
    const timestamp = now();
    for (const entry of batch) {
      db.prepare("UPDATE delivery SET inbox_state='drained',updated_at=? WHERE id=?")
        .run(timestamp, entry.deliveryId);
    }
    const last = batch.at(-1)?.view;
    if (last) {
      runtime.lastSeenSeq = Math.max(runtime.lastSeenSeq, Number(last.seq) || 0);
      runtime.lastSeenMsgId = last.message_id || last.id || runtime.lastSeenMsgId;
    }
    return {
      events: batch.map((entry) => entry.view),
      last_seen_msgId: runtime.lastSeenMsgId,
      last_seen_seq: runtime.lastSeenSeq,
      reply_target: null,
      pending_notice_ids: [],
      wake_reason: batch.length ? "message" : null,
      has_more: false,
    };
  }

  function viewTarget(view) {
    if (view.channel_type === "thread" && view.parent_channel_name) {
      if (view.parent_channel_type === "dm") return `dm:@${view.parent_channel_name}:${view.channel_name}`;
      return `#${view.parent_channel_name}:${view.channel_name}`;
    }
    if (view.channel_type === "dm") return `dm:@${view.channel_name}`;
    return `#${view.channel_name}`;
  }

  function peekInbox(agent) {
    const groups = new Map();
    const queue = visibleQueue(agent.id);
    for (const entry of queue) {
      const target = viewTarget(entry.view);
      if (!groups.has(target)) groups.set(target, []);
      groups.get(target).push(entry);
    }
    const rows = [...groups.entries()].map(([target, entries]) => {
      const first = entries[0];
      const latest = entries.at(-1);
      const flags = new Set();
      for (const entry of entries) {
        if (entry.view.mentioned) flags.add("mention");
        if (entry.view.channel_type === "thread") flags.add("thread");
        if (entry.view.channel_type === "dm") flags.add("dm");
      }
      return {
        target,
        channelId: first.channelId,
        channelType: first.view.channel_type,
        pendingCount: entries.length,
        firstPendingMsgId: first.view.message_id || first.view.id,
        firstPendingSeq: Number(first.view.seq) || 0,
        latestMsgId: latest.view.message_id || latest.view.id,
        latestSeq: Number(latest.view.seq) || 0,
        latestSenderName: latest.view.sender_name,
        latestSenderType: latest.view.sender_type,
        flags: [...flags],
      };
    });
    // reminder app 项：已到期且未 ack 的触发（逐 revision 结算），
    // 与 message_target 项合并返回；ack 后进入 acknowledged_app_sources。
    const appItems = pendingReminderAppItems(db, agent.id);
    return {
      rows,
      items: [...rows.map((row) => ({ source: "message_target", row })), ...appItems],
      pending_targets: rows.length,
      pending_messages: queue.length,
      pending_app_items: appItems.length,
      acknowledged_app_sources: acknowledgedReminderSources(db, agent.id),
    };
  }

  function peekWakeHints(agent, { since, limit = 50 } = {}) {
    const all = visibleQueue(agent.id);
    const lastHintSeq = all.at(-1)?.seq ?? null;
    if (since === "latest") {
      return {
        hints: [],
        wake_hints: [],
        last_seen_hint_seq: lastHintSeq,
        last_hint_seq: lastHintSeq,
        has_more: false,
      };
    }
    const sinceSeq = Number(since) || 0;
    const boundedLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const matching = all.filter((entry) => entry.seq > sinceSeq);
    const page = matching.slice(0, boundedLimit);
    const hints = page.map((entry) => ({
      hintId: entry.deliveryId,
      hint_id: entry.deliveryId,
      messageId: entry.view.message_id || entry.view.id,
      message_id: entry.view.message_id || entry.view.id,
      seq: entry.seq,
      target: viewTarget(entry.view),
      targetType: entry.view.channel_type,
      target_type: entry.view.channel_type,
      reason: "message",
      wake_reason: "message",
      createdAt: entry.view.createdAt,
      created_at: entry.view.createdAt,
    }));
    return {
      hints,
      wake_hints: hints,
      last_seen_hint_seq: sinceSeq || null,
      last_hint_seq: lastHintSeq,
      has_more: matching.length > page.length,
    };
  }

  // Cloud runner frames enter the same inbound log and runtime bookkeeping as
  // websocket frames, so the outer lifecycle wrapper and the activity board
  // treat Devix agents exactly like local ones.
  function receiveCloudFrame(frame) {
    const agentId = frame.agentId;
    const member = getMemberById(db, agentId);
    if (member?.kind !== "agent") return;
    const ownedByCloud = cloud && member.computer_id === cloud.computerId;
    const ownedByFam = fam && member.computer_id === fam.computerId;
    if (!ownedByCloud && !ownedByFam) return;
    inbound.push(frame);
    if (inbound.length > 200) inbound.shift();
    if (frame.type === "agent:deliver:ack") {
      db.prepare(
        "UPDATE delivery SET state='acked',updated_at=? WHERE id=? AND agent_id=? AND seq=?",
      ).run(now(), frame.deliveryId, agentId, Number(frame.seq) || 0);
      events.emit("delivery.ack", frame);
      return;
    }
    const runtime = runtimeFor(agentId);
    if (frame.type === "agent:status") {
      setAgentStatus(db, agentId, frame.status);
      if (frame.status === "active" && !runtime.started) runtime.startedAt = now();
      if (frame.status !== "active") runtime.startedAt = null;
      runtime.started = frame.status === "active";
      events.emit("agent.status", { agentId, status: frame.status });
    } else if (frame.type === "agent:activity") {
      noteActivity(agentId, frame);
      events.emit("agent.activity", frame);
    } else if (frame.type === "agent:session") {
      runtime.sessionId = frame.sessionId || null;
      events.emit("agent.session", frame);
    }
  }

  // replayAgent without a daemon entry: the cloud runner has no sentDeliveries
  // set, and it calls this exactly once per successful (re)start.
  function replayCloudAgent(agentId) {
    const rows = db.prepare(
      `SELECT * FROM delivery
       WHERE agent_id=? AND inbox_state='pending' AND state<>'failed' ORDER BY seq`,
    ).all(agentId);
    const queue = queueFor(agentId);
    for (const row of rows) {
      const item = persistedDelivery(agentId, row);
      if (!item) continue;
      if (!queue.some((queued) => queued.deliveryId === item.deliveryId)) {
        queue.push(item);
        queue.sort((left, right) => left.seq - right.seq);
      }
      const frame = {
        type: "agent:deliver",
        agentId,
        seq: item.seq,
        deliveryId: item.deliveryId,
        message: item.view,
      };
      if (!sendToAgent(agentId, frame)) continue;
      db.prepare(
        "UPDATE delivery SET state='delivered',attempts=attempts+1,updated_at=? WHERE id=?",
      ).run(now(), item.deliveryId);
      events.emit("delivery", {
        agentId,
        deliveryId: item.deliveryId,
        deliverySeq: item.seq,
        messageSeq: Number(item.view.seq),
        replay: true,
        sent: true,
      });
    }
  }

  function handleInbound(entry, frame) {
    inbound.push(frame);
    if (inbound.length > 200) inbound.shift();
    const agentId = frame.agentId;
    if (frame.type === "ready") {
      entry.ready = true;
      const timestamp = now();
      const runtimesReported = Array.isArray(frame.runtimes)
        ? frame.runtimes.filter((runtime) => typeof runtime === "string")
        : [];
      db.prepare(
        `UPDATE computer SET runtimes_json=?,hostname=?,os=?,daemon_version=?,ready_at=?,last_seen_at=?
         WHERE id=?`,
      ).run(
        JSON.stringify(runtimesReported),
        typeof frame.hostname === "string" ? frame.hostname : null,
        typeof frame.os === "string" ? frame.os : null,
        typeof frame.daemonVersion === "string" ? frame.daemonVersion : null,
        timestamp,
        timestamp,
        entry.machineId,
      );
      const running = new Set(frame.runningAgents || []);
      entry.runningAgents = running;
      for (const id of running) {
        if (bindAgent(entry, id)) {
          updateAgentState(id, true);
          replayAgent(entry, id);
        }
      }
      // 对账补「减」：服务端仍标记 active、但 daemon 运行集不含的本机 agent，
      // 纠正为 stopped，消除「服务端 started=true 与 daemon 实际进程脱节」的 stop 干等源头。
      const staleActive = db.prepare(
        "SELECT id FROM member WHERE kind='agent' AND computer_id=? AND status='active' AND deleted_at IS NULL",
      ).all(entry.machineId);
      for (const row of staleActive) {
        if (!running.has(row.id)) {
          // daemon 权威运行集已不含它：这是真实停跑，撤销断连宽限直接对账。
          clearDisconnectGrace(row.id);
          updateAgentState(row.id, false);
        }
      }
      emitMachineStatus(entry.machineId);
      settleUpgradesByVersionEvidence(entry.machineId, typeof frame.daemonVersion === "string" ? frame.daemonVersion : null);
      return;
    }
    if (frame.type === "machine:runtime_models:result") {
      runtimeModelsResult(entry, frame);
      return;
    }
    if (frame.type === "computer:upgrade:progress") {
      computerUpgradeProgress(entry, frame);
      return;
    }
    if (frame.type === "computer:upgrade:done") {
      computerUpgradeDone(entry, frame);
      return;
    }
    if (!agentId || !ownedMember(entry, agentId)) return;
    if (frame.type === "agent:deliver:ack") {
      db.prepare(
        "UPDATE delivery SET state='acked',updated_at=? WHERE id=? AND agent_id=? AND seq=?",
      ).run(now(), frame.deliveryId, agentId, Number(frame.seq) || 0);
      events.emit("delivery.ack", frame);
      return;
    }
    if (frame.type === "agent:consumed") {
      // daemon 本地桥（raft message check / events 本地应答）消费了消息时补报
      // 消费回执：ack 只证明传输送达，这里才证明 agent 真的读到。没有它，
      // inbox_state 永远 pending，重连重投又被 daemon 本地账本去重，消息卡死。
      const deliveryIds = Array.isArray(frame.deliveryIds)
        ? frame.deliveryIds.filter((id) => typeof id === "string" && id) : [];
      for (const deliveryId of deliveryIds) {
        const row = db.prepare("SELECT agent_id FROM delivery WHERE id=?").get(deliveryId);
        if (row?.agent_id === agentId) drainDelivery(agentId, deliveryId);
      }
      const messageIds = Array.isArray(frame.messageIds)
        ? frame.messageIds.filter((id) => typeof id === "string" && id) : [];
      if (messageIds.length) consumeRead(agentId, messageIds);
      return;
    }
    const previouslyBound = agentDaemons.get(agentId) === entry;
    const previouslyStarted = runtimeFor(agentId).started;
    bindAgent(entry, agentId);
    const runtime = runtimeFor(agentId);
    if (frame.type === "agent:status") {
      setAgentStatus(db, agentId, frame.status);
      if (frame.status === "active" && !runtime.started) runtime.startedAt = now();
      if (frame.status !== "active") runtime.startedAt = null;
      runtime.started = frame.status === "active";
      if (frame.status === "active") entry.runningAgents.add(agentId);
      else entry.runningAgents.delete(agentId);
      events.emit("agent.status", { agentId, status: frame.status });
    } else if (frame.type === "agent:activity") {
      noteActivity(agentId, frame);
      events.emit("agent.activity", frame);
    } else if (frame.type === "agent:session") {
      runtime.sessionId = frame.sessionId || null;
      events.emit("agent.session", frame);
    } else if (frame.type === "agent:session:invalidate") {
      runtime.sessionId = null;
    }
    // A sleeping agent that is woken by a new message reports status/activity on
    // an already-bound connection, so the ready-frame replay never runs for it.
    // Replay on first bind and on every stopped->running transition instead.
    const justStarted = frame.type === "agent:status" && frame.status === "active" && !previouslyStarted;
    if (!previouslyBound || justStarted) replayAgent(entry, agentId);
  }

  function upgrade(req, socket) {
    const url = new URL(req.url, "http://localhost");
    const key = req.headers["sec-websocket-key"];
    if (url.pathname !== "/daemon/connect" || !key) {
      socket.destroy();
      return;
    }
    const computer = computerByCredential(db, bearer(req));
    if (!computer) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n"
      + "Upgrade: websocket\r\n"
      + "Connection: Upgrade\r\n"
      + `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
    );
    const entry = {
      socket,
      remote: `${req.socket.remoteAddress}:${req.socket.remotePort}`,
      machineId: computer.id,
      ready: false,
      agentIds: new Set(),
      // daemon 上报的权威运行集（ready.runningAgents + agent:status 维护）。
      // stop 时据此判断 agent 是否真在 daemon 上运行，避免「无进程静默返回」致干等超时。
      runningAgents: new Set(),
      sentDeliveries: new Set(),
      send(frame) {
        socket.write(encodeFrame(JSON.stringify(frame)));
      },
    };
    daemons.add(entry);
    db.prepare("UPDATE computer SET last_seen_at=? WHERE id=?").run(now(), computer.id);
    emitMachineStatus(computer.id);
    const parse = makeParser((event) => {
      if (event.kind === "ping") {
        try {
          socket.write(encodeControl(0xa));
        } catch {}
      } else if (event.kind === "close") {
        try {
          socket.end();
        } catch {}
      } else if (event.kind === "message") {
        handleInbound(entry, event.message);
      }
    });
    socket.on("data", parse);
    socket.on("error", () => {});
    socket.on("close", () => {
      daemons.delete(entry);
      for (const [key, request] of modelRequests) {
        if (request.entry === entry) {
          settleModelRequest(
            key,
            modelError(entry.machineId, request.runtime, "machine_disconnected", request.requestId),
          );
        }
      }
      for (const [key, request] of upgradeRequests) {
        if (request.entry === entry) {
          // 升级在途期间的断连一律不判失败，转 restarting 进度态挂起等 reconcile
          // 补报（超时兜底不变）。不能只认 handing-over/restarting：K 协调器写完
          // handing-over 后 ~40ms 内即停旧 service/daemon，客户端 500ms 轮询来不及
          // 把该相位回传服务端，按最后可见相位（如 downloading）判失败会误杀正常升级。
          // 成功/失败终态均由重连后的 reconcile 回执结算（rolled-back 也带真实 reason）。
          const snapshot = upgradeStatus.get(entry.machineId);
          if (snapshot?.phase === "progress") {
            const progress = {
              machineId: entry.machineId,
              requestId: request.requestId,
              phase: "progress",
              stage: "restarting",
              version: snapshot.version || null,
              downloaded: null,
              total: null,
            };
            noteUpgradeStatus(entry.machineId, progress);
            events.emit("machine.upgrade", progress);
            continue;
          }
          const result = upgradeError(entry.machineId, "machine_disconnected", request.requestId);
          if (settleUpgradeRequest(key, result)) events.emit("machine.upgrade", { ...result, phase: "done" });
        }
      }
      for (const agentId of entry.agentIds) {
        if (agentDaemons.get(agentId) === entry) agentDaemons.delete(agentId);
        // 断连不立即判停：挂宽限期等重连对账，避免休眠/断网窗口内徽章翻转。
        if (!closing && !agentDaemons.has(agentId)) scheduleDisconnectGrace(agentId);
      }
      entry.agentIds.clear();
      if (!closing) emitMachineStatus(entry.machineId);
    });
    entry.send({ type: "machine:context", machineId: computer.id, serverId: config.serverId });
  }

  function disconnectMachine(machineId) {
    const connections = machineConnections(machineId);
    for (const daemon of connections) daemon.socket.destroy();
    return connections.length;
  }

  function snapshot() {
    const members = listMembers(db, "agent").map((member) => {
      const runtime = runtimeFor(member.id);
      return {
        id: member.id,
        name: member.name,
        displayName: member.display_name || member.name,
        runtime: member.runtime,
        model: member.model,
        status: member.status,
        started: runtime.started,
        deliverySeq: Number(member.delivery_seq),
        pending: queueFor(member.id).length,
        lastSeenSeq: runtime.lastSeenSeq,
        sends: runtime.sends,
        sessionId: runtime.sessionId,
        activity: runtime.activity,
        activityLog: runtime.activityLog.slice(-ACTIVITY_SNAPSHOT_LIMIT),
        startedAt: runtime.startedAt,
        lastActivityAt: runtime.lastActivityAt,
        lastOutputAt: runtime.lastOutputAt,
        lastOutputMsgId: runtime.lastOutputMsgId,
      };
    });
    return {
      daemons: daemons.size,
      fanoutMode,
      maxAgentHops,
      computers: listComputers(db).map(machineView),
      agents: members,
      inboundCount: inbound.length,
      inbound: inbound.slice(-30),
    };
  }

  const keepalive = setInterval(() => broadcast({ type: "ping" }), 25_000);
  keepalive.unref();

  return {
    events,
    broadcast,
    deliver,
    drainEvents,
    consumeRead,
    consumeResponded,
    reconcileInbox,
    peekInbox,
    peekWakeHints,
    isStarted(agentId) {
      return runtimeFor(agentId).started;
    },
    noteSend(agentId) {
      runtimeFor(agentId).sends += 1;
    },
    noteMessage(message) {
      const sender = getMemberById(db, message.sender_id);
      if (sender?.kind === "agent") noteOutput(sender.id, message);
      const view = toHumanMessage(db, message);
      events.emit("message.created", view);
      if (view.attachments?.length) {
        // The SSE message stream is scoped to one channel id, so a thread upload
        // would never reach the parent channel. This signal lets the file panel
        // of both the thread and its parent refresh themselves.
        const channel = getChannelById(db, message.channel_id);
        events.emit("files.changed", {
          channelId: message.channel_id,
          parentChannelId: channel?.parent_channel_id || null,
          attachmentIds: view.attachments.map((attachment) => attachment.id),
        });
      }
      if (message.channel_kind === "thread") {
        // The reply-count badge lives on the parent channel's root/summary
        // message, which this channel-scoped stream never updates. Push an
        // authoritative count so the badge stays live without a refetch.
        const thread = getChannelById(db, message.channel_id);
        const root = thread?.root_message_id ? getMessageById(db, thread.root_message_id) : null;
        if (thread?.parent_channel_id && root) {
          events.emit("thread.replies.changed", {
            parentChannelId: thread.parent_channel_id,
            threadId: thread.id,
            rootMessageId: root.id,
            replyCount: threadReplyCount(db, root.id),
          });
        }
      }
    },
    snapshot,
    startAgents,
    stopAgents,
    detectRuntimeModels,
    requestComputerUpgrade,
    getUpgradeStatus: (machineId) => upgradeStatus.get(machineId) || null,
    receiveCloudFrame,
    replayCloudAgent,
    // 服务端自产活动帧注入（如自动恢复监督器的 stalled_recovery/computer_restarted）：
    // 与 daemon 上行的 agent:activity 同一存储路径，看板下一轮刷新即见。
    noteActivity,
    disconnectMachine,
    upgrade,
    close() {
      closing = true;
      clearInterval(keepalive);
      for (const timer of disconnectGrace.values()) clearTimeout(timer);
      disconnectGrace.clear();
      for (const [key, request] of modelRequests) {
        settleModelRequest(key, modelError(request.entry.machineId, request.runtime, "server_closed"));
      }
      for (const [key, request] of upgradeRequests) {
        settleUpgradeRequest(key, upgradeError(request.entry.machineId, "server_closed", request.requestId));
      }
      for (const daemon of daemons) daemon.socket.destroy();
      daemons.clear();
      agentDaemons.clear();
    },
  };
}
