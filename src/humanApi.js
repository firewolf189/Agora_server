import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ACTIVITY_THRESHOLDS } from "./activityBoard.js";
import { writeAudit } from "./auditLog.js";
import {
  accessibleAttachment,
  attachmentInChannel,
  attachmentView,
  countChannelFiles,
  listChannelFiles,
  MAX_MESSAGE_ATTACHMENTS,
  validateMessageAttachments,
} from "./attachments.js";
import { agentAvatarValue, channelAvatarValue } from "./avatars.js";
import { unreadSummary, mentionHistory, markChannelRead } from "./unread.js";
import {
  addChannelMember,
  ALL_CHANNEL_NAME,
  assertChannelMember,
  assertHumanNotMuted,
  createChannel,
  ensureDm,
  ensureGeneral,
  getChannelById,
  getChannelByName,
  listChannelMembers,
  listChannelMembersByChannel,
  listChannels,
  listThreads,
  normalizeChannelName,
  removeChannelMember,
  resolveTarget,
  setChannelDefaultAgent,
  syncGeneralMembers,
  validChannelName,
} from "./channels.js";
import {
  attachCommand,
  computerView,
  createPendingComputer,
  getComputerById,
  getComputerByName,
  installCommand,
  installScriptUrl,
  isVirtualComputer,
  listComputers,
  parseRuntimes,
  validComputerName,
} from "./computers.js";
import { readCodexModels } from "./codexModels.js";
import {
  cloudCredentialView,
  deleteCloudCredential,
  getCloudCredential,
  isCloudRuntime,
  normalizeCredentialInput,
  probeCloudCredential,
  saveCloudCredential,
} from "./cloudCredentials.js";
import { FAM_ENV_BASE_URLS } from "./famAgent.js";
import { config } from "./config.js";
import { normalizeMentionKey, now, withTransaction } from "./db.js";
import { json, parseJson } from "./http.js";
import { formatTarget } from "./ids.js";
import { humanChannelMembers } from "./inviteApi.js";
import { renderInstallScript } from "./installScript.js";
import { channelIdForShareToken } from "./shareApi.js";
import {
  getMemberByHandle,
  getMemberById,
  listMembers,
  publicMember,
  upsertMember,
  withAgentDisplayNameValidation,
} from "./members.js";
import { validUnicodeName } from "./nameRules.js";
import {
  createOnboardingComputer,
  createOnboardingTemplate,
  onboardingState,
} from "./onboarding.js";
import {
  appendHumanMessage,
  appendMessage,
  ensureThreadForMessage,
  getMessageById,
  listMessages,
  toHumanMessage,
} from "./messages.js";
import {
  actorFromMember,
  claimTask,
  createTaskFromMessage,
  deleteTask,
  getTaskByMessage,
  getTaskByNumber,
  listChannelTasks,
  reopenTask,
  reviewTask,
  TASK_STATUSES,
  taskEnvelope,
  taskHistory,
  unclaimTask,
  updateTaskStatus,
  assignTask,
} from "./tasks.js";

function requestError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  throw error;
}

function badRequest(code, message) {
  requestError(400, code, message);
}

function descriptionValue(value, maxLength, { required = false } = {}) {
  if (typeof value !== "string") {
    if (!required && value == null) return null;
    badRequest("invalid_description", "description must be a string");
  }
  const description = value.trim();
  if (required && !description) badRequest("description_required", "agent description is required");
  if (description.length > maxLength) {
    badRequest("invalid_description", `description must be at most ${maxLength} characters`);
  }
  return description || null;
}

function channelView(db, channel, humanId = config.humanId) {
  channel = getChannelById(db, channel.id) || channel;
  const peer = channel.kind === "dm"
    ? listChannelMembers(db, channel.id).find((member) => member.id !== humanId) || null
    : null;
  // 每个用户都有自己的 #ALL（系统频道），不再以固定 id 判定。
  const systemChannel = channel.name === ALL_CHANNEL_NAME && channel.kind === "public";
  return {
    id: channel.id,
    name: peer?.display_name || peer?.name || channel.name,
    description: channel.description || null,
    kind: channel.kind,
    type: channel.kind === "public" ? "channel" : channel.kind,
    system: systemChannel,
    editable: !systemChannel && ["public", "private"].includes(channel.kind),
    // 删除权归 owner；私聊可删（归档隐藏语义），#ALL 与 thread 不可删。
    deletable: !systemChannel && ["public", "private", "dm"].includes(channel.kind)
      && (!channel.owner_id || channel.owner_id === humanId),
    target: peer ? `dm:@${peer.name}` : formatTarget(channel),
    parentChannelId: channel.parent_channel_id || null,
    shortId: channel.short_id || null,
    rootMessageId: channel.root_message_id || null,
    avatarUrl: channel.avatar_url || null,
    peer: peer ? publicMember(peer) : null,
    defaultAgentId: channel.default_agent_id || null,
    defaultAgent: channel.default_agent_id && getMemberById(db, channel.default_agent_id)
      ? publicMember(getMemberById(db, channel.default_agent_id))
      : null,
    ownerId: channel.owner_id || null,
    seq: Number(channel.seq_counter),
    messageCount: Number(db.prepare(
      "SELECT COUNT(*) AS count FROM message WHERE channel_id=?",
    ).get(channel.id).count),
    memberCount: Number(db.prepare(
      `SELECT COUNT(*) AS count FROM channel_member cm JOIN member m ON m.id=cm.member_id
       WHERE cm.channel_id=? AND cm.left_at IS NULL AND m.deleted_at IS NULL`,
    ).get(channel.id).count),
    taskStats: (() => {
      const row = db.prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN status='in_review' THEN 1 ELSE 0 END),0) AS inReview
         FROM task WHERE channel_id=? AND deleted_at IS NULL`,
      ).get(channel.id);
      return { total: Number(row.total), inReview: Number(row.inReview) };
    })(),
    fileCount: countChannelFiles(db, channel.id, humanId),
    lastMessage: lastMessagePreview(db, channel.id),
  };
}

// 会话列表预览：取频道内最新一条消息，附带发送者显示名与附件标记。
// 仅用于手机端会话列表，PC 端不消费该字段。
function lastMessagePreview(db, channelId) {
  const row = db.prepare(
    `SELECT m.content, m.sender_id, m.created_at,
            (SELECT COUNT(*) FROM message_attachment ma WHERE ma.message_id = m.id) AS attachmentCount
     FROM message m WHERE m.channel_id=? ORDER BY m.seq DESC LIMIT 1`,
  ).get(channelId);
  if (!row) return null;
  const sender = getMemberById(db, row.sender_id);
  const text = String(row.content || "").replace(/\s+/g, " ").trim();
  return {
    preview: text.length > 80 ? `${text.slice(0, 80)}…` : text,
    senderName: sender?.display_name || sender?.name || null,
    attachmentCount: Number(row.attachmentCount),
    at: row.created_at,
  };
}

// 租户隔离辅助：只认本人创建的 Agent / 本人可见的机器（owner 为 NULL 的
// 虚拟/共享机器对所有人可见）。
function ownAgent(db, agentId, humanId) {
  const member = getMemberById(db, agentId);
  return member?.kind === "agent" && member.creator_id === humanId ? member : null;
}

function visibleComputer(db, computerId, humanId) {
  const computer = getComputerById(db, computerId);
  return computer && (!computer.owner_id || computer.owner_id === humanId) ? computer : null;
}

// 同群共享的他人 Agent 行：活动证据（在干什么/静默多久/积压计数）对同群
// 成员可见，但收件箱与待决策明细只保留查看者本人频道的条目——其他租户
// 频道的消息预览/频道名不能随看板泄露。聚合计数保持真实值不改写。
function sharedAgentRow(agent, ownChannels) {
  const backlog = agent.backlog || {};
  const waitingHuman = agent.waitingHuman || {};
  return {
    ...agent,
    backlog: {
      ...backlog,
      byChannel: (backlog.byChannel || []).filter((bucket) => ownChannels.has(bucket.channelId)),
      items: (backlog.items || []).filter((item) => ownChannels.has(item.channelId)),
    },
    waitingHuman: {
      ...waitingHuman,
      items: (waitingHuman.items || []).filter((item) => ownChannels.has(item.channelId)),
    },
  };
}

// 看板可见集：本人 Agent + 本人所在频道（含线程）的成员 Agent（同群共享，
// 调用他人 Agent 时也能看到它的活动面板）。SQLite 进程内同步读，直接装配。
function boardScope(db, humanId) {
  const ownChannels = new Set(listChannels(db, { memberId: humanId, includeThreads: true })
    .map((channel) => channel.id));
  const channelAgents = new Set();
  for (const members of listChannelMembersByChannel(db, [...ownChannels]).values()) {
    for (const member of members) {
      if (member.kind === "agent") channelAgents.add(member.id);
    }
  }
  return {
    own: new Set(listMembers(db, "agent", humanId).map((member) => member.id)),
    ownChannels,
    channelAgents,
  };
}

// 全局活动看板按租户裁剪：保留本人 ∪ 同群成员 Agent，以及本人频道的待人工决策。
function scopedBoardPayload(db, payload, humanId) {
  if (!payload) return payload;
  const { own, ownChannels, channelAgents } = boardScope(db, humanId);
  const visible = (agentId) => own.has(agentId) || channelAgents.has(agentId);
  const agents = (payload.agents || [])
    .filter((agent) => visible(agent.id))
    .map((agent) => (own.has(agent.id) ? agent : sharedAgentRow(agent, ownChannels)));
  const attention = (payload.attention || []).filter((item) => visible(item.agentId));
  const gates = (payload.waitingHuman?.gates || []).filter((gate) => ownChannels.has(gate.channelId));
  const held = (payload.waitingHuman?.held || []).filter((item) => ownChannels.has(item.channelId));
  return {
    ...payload,
    agents,
    attention,
    waitingHuman: { gates, heldCount: held.length, held },
    counts: {
      ...payload.counts,
      running: agents.length,
      working: agents.filter((agent) => agent.working).length,
      holding: agents.filter((agent) => agent.holding).length,
      awaitingReceipt: agents.filter((agent) => agent.owesReceipt && !agent.working && !agent.holding).length,
      attention: attention.length,
      agentsWithAttention: new Set(attention.map((item) => item.agentId)).size,
      critical: attention.filter((item) => item.severity === "critical").length,
      waitingHuman: held.length,
    },
  };
}

function agentView(member, runtime = {}, computer = null, credential = null) {
  return {
    ...publicMember(member),
    creatorId: member.creator_id || null,
    computerId: member.computer_id || null,
    computerName: computer?.display_name || computer?.name || null,
    workspacePath: member.workspace_path || null,
    cloudCredential: credential,
    started: runtime.started || false,
    pending: runtime.pending || 0,
    sends: runtime.sends || 0,
    lastSeenSeq: runtime.lastSeenSeq || 0,
    sessionId: runtime.sessionId || null,
    activity: runtime.activity || null,
    lifecycleState: runtime.lifecycleState || (runtime.started ? "running" : "stopped"),
    operationId: runtime.operationId || null,
    operationType: runtime.operationType || null,
    launchId: runtime.launchId || null,
    lifecycleError: runtime.error || null,
  };
}

const MINUTE_MS = 60_000;

function durationLabel(value) {
  const ms = Math.max(0, Number(value) || 0);
  if (ms < MINUTE_MS) return `${Math.floor(ms / 1000)} 秒`;
  const minutes = Math.floor(ms / MINUTE_MS);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
}

function emptyBoardPayload() {
  return {
    generatedAt: now(),
    thresholds: ACTIVITY_THRESHOLDS,
    agents: [],
    attention: [],
    counts: { running: 0, attention: 0, agentsWithAttention: 0, critical: 0 },
  };
}

// The nudge draft is assembled exclusively from server-observed evidence: no
// percentage, no ETA, no judgement about the quality of the agent's work. An
// agent that is merely busy gets a plain request for a status receipt.
function buildNudgeDraft(agent) {
  if (!agent) return "";
  const lines = [`@${agent.displayName} 进度催办（以下均为服务端客观信号，不是主观评价）：`];
  const backlog = agent.backlog;
  const silence = agent.output?.silenceMs;
  // Silence is only worth reporting when the agent actually owes a receipt.
  if (silence != null && (backlog?.total ?? 0) > 0) {
    lines.push(`- 你已 ${durationLabel(silence)} 没有在频道发言，同时还有 ${backlog.total} 条投递未消费。`);
  }
  if (backlog?.mentioned > 0) {
    const channels = (backlog.byChannel || [])
      .filter((bucket) => bucket.mentioned > 0)
      .map((bucket) => `${bucket.channelLabel}(${bucket.mentioned})`)
      .join("、");
    lines.push(
      `- 有 ${backlog.mentioned} 条 @你（含私信）的消息尚未处理，最老已等待 ${durationLabel(backlog.oldestMentionedAgeMs)}`
      + `${channels ? `，来自 ${channels}` : ""}。`,
    );
  }
  const active = (kind) => agent.signals?.find((signal) => signal.kind === kind && !signal.suppressed);
  const unwoken = active("unwoken");
  if (unwoken) {
    lines.push(
      `- 最老的一条投递已等待 ${durationLabel(unwoken.metrics?.waitedMs)}，这期间服务端没有观察到你任何动作或发言，`
      + "疑似投递未唤醒会话。",
    );
  }
  const unobserved = active("unobserved");
  if (unobserved) {
    lines.push(
      `- 已 ${durationLabel(unobserved.metrics?.gapMs)} 没有收到活动帧`
      + `${unobserved.metrics?.neverObserved ? "（本次会话尚未观察到任何活动）" : ""}。`,
    );
  }
  const action = agent.currentAction;
  if (action?.toolName) {
    const target = action.target ? ` ${action.target}` : "";
    const repeat = action.repeatCount > 1 ? `，已连续重复 ${action.repeatCount} 次` : "";
    lines.push(`- 当前动作：${action.toolName}${target}${repeat}。`);
  }
  const stalled = active("stalled");
  if (stalled) {
    lines.push(`- 运行时报告异常状态：${stalled.metrics?.detail || stalled.metrics?.detailKind}。`);
  }
  if (lines.length === 1) lines.push("- 目前未观察到异常信号，仅需一次进度回执。");
  lines.push("请先在频道回执：当前在做什么、结论何时给出、以及上述待办的优先级。若需要调整优先级，请明确说明后再继续。");
  return lines.join("\n");
}

function writeSse(res, event, data, id = null) {
  if (res.destroyed || res.writableEnded) return false;
  if (id !== null) res.write(`id: ${id}\n`);
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
  return true;
}

function computerResourceView(db, computer, runtime, publicUrl, latestVersion = null, upgrade = null) {
  const agentCount = Number(db.prepare(
    "SELECT COUNT(*) AS count FROM member WHERE computer_id=? AND kind='agent' AND deleted_at IS NULL",
  ).get(computer.id).count);
  return {
    ...computerView(computer, runtime),
    agentCount,
    deletable: !isVirtualComputer(computer) && agentCount === 0,
    attachCommand: attachCommand(computer, publicUrl),
    installCommand: installCommand(computer, publicUrl),
    installScriptUrl: installScriptUrl(computer, publicUrl),
    latestVersion,
    upgrade,
  };
}

export function createHumanApi({ db, hub, fanout, publicUrl, codexConfigPath, attachmentStorage, avatarStorage, board = null, releaseDir = config.releaseDir }) {
  const clients = new Set();

  function agentViews(humanId) {
    const runtimes = new Map(hub.snapshot().agents.map((agent) => [agent.id, agent]));
    return listMembers(db, "agent", humanId).map((member) => agentView(
      member,
      runtimes.get(member.id),
      getComputerById(db, member.computer_id),
      cloudCredentialView(db, member),
    ));
  }

  function computerViews(humanId) {
    const runtimes = new Map(hub.snapshot().computers.map((computer) => [computer.id, computer]));
    const latestVersion = latestReleaseVersion();
    return listComputers(db)
      .filter((computer) => !computer.owner_id || computer.owner_id === humanId)
      .map((computer) => computerResourceView(
      db,
      computer,
      runtimes.get(computer.id),
      publicUrl,
      latestVersion,
      hub.getUpgradeStatus?.(computer.id) || null,
    ));
  }

  // 发布源当前版本（根 manifest）：供机器视图 latestVersion 与升级端点校验。
  // 文件极小且只读，同步读取即可；缺失/非法一律视为无可用发布。
  function latestReleaseVersion() {
    try {
      const rootManifest = JSON.parse(fs.readFileSync(path.join(releaseDir, "manifest.json"), "utf8"));
      const version = typeof rootManifest?.version === "string" ? rootManifest.version : null;
      return version && /^[\w.-]+$/.test(version) ? version : null;
    } catch {
      return null;
    }
  }

  function channelAgentViews(channelId) {
    const runtimes = new Map(hub.snapshot().agents.map((agent) => [agent.id, agent]));
    return listChannelMembers(db, channelId)
      .filter((member) => member.kind === "agent")
      .map((member) => agentView(
        member,
        runtimes.get(member.id),
        getComputerById(db, member.computer_id),
        cloudCredentialView(db, member),
      ));
  }

  function setChannelAgentMembership(channel, agentId, included) {
    return withTransaction(db, () => {
      const active = Boolean(db.prepare(
        "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
      ).get(channel.id, agentId));
      if (active === included) return false;
      const channels = [channel, ...listThreads(db, channel.id)];
      for (const item of channels) {
        if (included) addChannelMember(db, item.id, agentId);
        else removeChannelMember(db, item.id, agentId);
      }
      return true;
    });
  }

  function openEvents(req, res, url, humanId) {
    const human = getMemberById(db, humanId);
    const rawChannel = url.searchParams.get("channel") || url.searchParams.get("channelId");
    const channel = rawChannel
      ? resolveTarget(db, rawChannel, { senderId: human.id })
      : ensureGeneral(db, humanId);
    if (!channel) {
      json(res, 404, { code: "channel_not_found" });
      return;
    }
    assertChannelMember(db, channel.id, human.id);

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");

    // 跨租户事件不下发：只观察本人 Agent 与本人可见机器。
    const ownAgents = new Set(listMembers(db, "agent", humanId).map((member) => member.id));
    let lastSeq = Math.max(0, Number(
      req.headers["last-event-id"] || url.searchParams.get("since"),
    ) || 0);
    let closed = false;
    const sendMessage = (message) => {
      const seq = Number(message.seq);
      if (message.channelId !== channel.id || seq <= lastSeq) return;
      if (writeSse(res, "message.created", { message }, seq)) lastSeq = seq;
    };
    const onMessage = (message) => sendMessage(message);
    // Deliberately carries no SSE id: it is an invalidation signal, not a
    // replayable message, so it must not move the reconnect cursor.
    const onFilesChanged = (payload) => {
      if (payload?.channelId !== channel.id && payload?.parentChannelId !== channel.id) return;
      writeSse(res, "files.changed", payload);
    };
    // Same cursor-free invalidation pattern: thread replies never enter this
    // channel's message stream, but the root message badge must stay live.
    const onThreadReplies = (payload) => {
      if (payload?.parentChannelId !== channel.id) return;
      writeSse(res, "thread.replies.changed", payload);
    };
    // 任务板失效信号：同样不携 SSE id，任务板收到后重拉列表/详情。
    const onTaskChanged = (payload) => {
      if (payload?.channelId !== channel.id && payload?.parentChannelId !== channel.id) return;
      writeSse(res, "task.changed", payload);
    };
    // 成员资格变更：被移除/主动退出者的流收到该帧后立即清频道视图与列表项。
    const onMembership = (payload) => {
      if (payload?.memberId !== humanId) return;
      writeSse(res, "channel.membership", payload);
    };
    // 频道成员增删的广播失效信号：所有订阅者刷新频道列表以更新人数。
    const onMembersChanged = (payload) => {
      if (payload?.channelId !== channel.id && payload?.parentChannelId !== channel.id) return;
      writeSse(res, "channel.members.changed", payload);
    };
    const onStatus = (status) => {
      if (ownAgents.has(status?.agentId)) writeSse(res, "agent.status", status);
    };
    const onActivity = (activity) => {
      if (ownAgents.has(activity?.agentId)) writeSse(res, "agent.activity", activity);
    };
    const onMachineStatus = (status) => {
      const computer = status?.id ? getComputerById(db, status.id) : null;
      if (!computer || !computer.owner_id || computer.owner_id === humanId) {
        writeSse(res, "machine.status", status);
      }
    };
    // 升级进度/终态：与 machine.status 同样的 owner 过滤；不携 SSE id，
    // 纯失效信号，不参与重连游标。
    const onMachineUpgrade = (payload) => {
      const computer = payload?.machineId ? getComputerById(db, payload.machineId) : null;
      if (!computer || !computer.owner_id || computer.owner_id === humanId) {
        writeSse(res, "machine.upgrade", payload);
      }
    };
    const heartbeat = setInterval(() => writeSse(res, "heartbeat", {}), 15_000);
    heartbeat.unref();
    const client = { res, cleanup: null, heartbeat };
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      hub.events.off("message.created", onMessage);
      hub.events.off("files.changed", onFilesChanged);
      hub.events.off("thread.replies.changed", onThreadReplies);
      hub.events.off("task.changed", onTaskChanged);
      hub.events.off("channel.membership", onMembership);
      hub.events.off("channel.members.changed", onMembersChanged);
      hub.events.off("agent.status", onStatus);
      hub.events.off("agent.activity", onActivity);
      hub.events.off("machine.status", onMachineStatus);
      hub.events.off("machine.upgrade", onMachineUpgrade);
      clients.delete(client);
    };
    client.cleanup = cleanup;
    clients.add(client);
    hub.events.on("message.created", onMessage);
    hub.events.on("files.changed", onFilesChanged);
    hub.events.on("thread.replies.changed", onThreadReplies);
    hub.events.on("task.changed", onTaskChanged);
    hub.events.on("channel.membership", onMembership);
    hub.events.on("channel.members.changed", onMembersChanged);
    hub.events.on("agent.status", onStatus);
    hub.events.on("agent.activity", onActivity);
    hub.events.on("machine.status", onMachineStatus);
    hub.events.on("machine.upgrade", onMachineUpgrade);
    req.once("close", cleanup);
    res.once("close", cleanup);

    let cursor = lastSeq;
    for (;;) {
      const page = listMessages(db, channel.id, { after: cursor, limit: 200 });
      if (page.messages.length === 0) break;
      for (const row of page.messages) sendMessage(toHumanMessage(db, row));
      cursor = Number(page.messages.at(-1).seq);
      if (page.messages.length < 200) break;
    }
  }

  // One global stream for the whole board. Unlike the per-channel conversation
  // stream it carries no replay cursor: every frame is a complete replacement of
  // the observed state, so a reconnect simply asks for a fresh snapshot.
  function openBoardEvents(req, res, humanId) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");

    let closed = false;
    let lastSentAt = null;
    const onBoard = (payload) => {
      if (!payload || payload.generatedAt === lastSentAt) return;
      lastSentAt = payload.generatedAt;
      writeSse(res, "agent.board", scopedBoardPayload(db, payload, humanId));
    };
    const onAttention = (payload) => {
      const { own, channelAgents } = boardScope(db, humanId);
      const attention = (payload?.attention || [])
        .filter((item) => own.has(item.agentId) || channelAgents.has(item.agentId));
      writeSse(res, "agent.attention", {
        ...payload,
        attention,
        counts: {
          ...payload?.counts,
          attention: attention.length,
          agentsWithAttention: new Set(attention.map((item) => item.agentId)).size,
          critical: attention.filter((item) => item.severity === "critical").length,
        },
      });
    };
    const heartbeat = setInterval(() => writeSse(res, "heartbeat", {}), 15_000);
    heartbeat.unref();
    const client = { res, cleanup: null, heartbeat };
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      board?.events.off("agent.board", onBoard);
      board?.events.off("agent.attention", onAttention);
      clients.delete(client);
    };
    client.cleanup = cleanup;
    clients.add(client);
    // Subscribe before snapshotting: snapshot() itself emits, and the dedupe on
    // generatedAt keeps that from becoming a duplicate first frame.
    board?.events.on("agent.board", onBoard);
    board?.events.on("agent.attention", onAttention);
    req.once("close", cleanup);
    res.once("close", cleanup);
    if (board) board.snapshot();
    else onBoard(emptyBoardPayload());
  }

  // 任务板失效信号：携带任务所属频道，前端据此刷新列表与详情。
  function emitTaskChanged(task, parentChannelId = null) {
    if (!task) return;
    hub.events.emit("task.changed", {
      channelId: task.channel_id,
      parentChannelId,
      taskNumber: Number(task.task_number),
      status: task.status,
      updatedAt: task.updated_at,
    });
  }

  // 评审回执落在任务 Thread：验收不 @ 人；打回 @ 当前 assignee 并 fanout 唤醒 Agent。
  async function appendTaskReviewReceipt(task, { reviewer, decision, reason }) {
    const anchor = getMessageById(db, task.message_id);
    const thread = anchor?.thread_id ? getChannelById(db, anchor.thread_id) : null;
    if (!thread || thread.kind !== "thread") return null;
    const number = Number(task.task_number);
    const reviewerName = reviewer.display_name || reviewer.name;
    const mentionIds = decision === "reject" && task.claimed_by_type === "agent" && task.claimed_by_id
      ? [task.claimed_by_id]
      : undefined;
    const content = decision === "accept"
      ? `✅ 任务 #${number} 已验收通过（@${reviewerName}）`
      : `↩️ 任务 #${number} 被打回（@${reviewerName}）：${reason}`;
    const { message } = appendMessage(db, {
      channelId: thread.id,
      senderId: reviewer.id,
      senderType: "human",
      content,
      threadId: thread.id,
      rootMessageId: thread.root_message_id,
      mentionIds,
    });
    if (mentionIds?.length) {
      await fanout(message);
    } else {
      hub.noteMessage(message);
    }
    return message;
  }

  const handle = async function handleHumanApi(req, res, url, rawBody) {
    // 登录用户身份（中间件注入）；未鉴权路径兼容回退 admin。
    const humanId = req.ctx?.humanId || config.humanId;
    if (url.pathname === "/api/activity-board" && req.method === "GET") {
      json(res, 200, scopedBoardPayload(db, board ? board.snapshot() : emptyBoardPayload(), humanId));
      return true;
    }

    if (url.pathname === "/api/activity-board/events" && req.method === "GET") {
      openBoardEvents(req, res, humanId);
      return true;
    }

    const boardAgentMatch = url.pathname.match(/^\/api\/activity-board\/agents\/([^/]+)$/);
    if (boardAgentMatch && req.method === "GET") {
      if (!board) requestError(503, "activity_board_unavailable", "activity board is unavailable");
      const agentId = decodeURIComponent(boardAgentMatch[1]);
      const scope = boardScope(db, humanId);
      // 本人 Agent 或同群成员 Agent 可看详情；后者按共享口径过滤明细。
      if (!ownAgent(db, agentId, humanId) && !scope.channelAgents.has(agentId)) {
        json(res, 404, { code: "agent_not_found" });
        return true;
      }
      const agent = board.agentSnapshot(agentId);
      if (!agent) {
        json(res, 404, { code: "agent_not_found" });
        return true;
      }
      const view = scope.own.has(agentId) ? agent : sharedAgentRow(agent, scope.ownChannels);
      json(res, 200, { generatedAt: now(), thresholds: board.thresholds, agent: view });
      return true;
    }

    if (url.pathname === "/api/activity-board/ack" && req.method === "POST") {
      if (!board) requestError(503, "activity_board_unavailable", "activity board is unavailable");
      const body = parseJson(rawBody);
      const agentId = typeof body?.agentId === "string" ? body.agentId : "";
      const signalKey = typeof body?.signalKey === "string" ? body.signalKey : "";
      if (!agentId) badRequest("agent_required", "agentId is required");
      if (!ownAgent(db, agentId, humanId)) requestError(404, "agent_not_found", "agent does not exist");
      json(res, 200, { ok: true, ...board.ack(agentId, signalKey) });
      return true;
    }

    if (url.pathname === "/api/activity-board/mute" && req.method === "POST") {
      if (!board) requestError(503, "activity_board_unavailable", "activity board is unavailable");
      const body = parseJson(rawBody);
      const agentId = typeof body?.agentId === "string" ? body.agentId : "";
      if (!agentId) badRequest("agent_required", "agentId is required");
      if (!ownAgent(db, agentId, humanId)) requestError(404, "agent_not_found", "agent does not exist");
      const minutes = body?.minutes === undefined ? 30 : body.minutes;
      json(res, 200, { ok: true, ...board.mute(agentId, minutes) });
      return true;
    }

    const avatarMatch = url.pathname.match(/^\/api\/avatars\/([a-f0-9]{32}\.(?:png|jpg|webp))$/);
    if (avatarMatch && (req.method === "GET" || req.method === "HEAD")) {
      await avatarStorage.serve(res, avatarMatch[1], { head: req.method === "HEAD" });
      return true;
    }

    if (url.pathname === "/api/avatars" && req.method === "POST") {
      if (!avatarStorage) requestError(503, "avatar_storage_unavailable", "avatar storage is unavailable");
      const avatar = await avatarStorage.receive(req);
      json(res, 201, { url: avatar.url, sizeBytes: avatar.sizeBytes });
      return true;
    }

    if (url.pathname === "/api/attachments" && req.method === "POST") {
      const received = await attachmentStorage.receive(req);
      try {
        const channel = getChannelById(db, received.fields.channelId);
        if (!channel) {
          json(res, 404, { code: "channel_not_found", message: "Channel not found" });
          return true;
        }
        assertChannelMember(db, channel.id, humanId);
        const attachment = await attachmentStorage.create(received.file, {
          db, uploaderAgentId: humanId, channelId: channel.id,
        });
        json(res, 201, attachmentView(attachment));
      } finally {
        await attachmentStorage.discard(received.file);
      }
      return true;
    }

    if (url.pathname === "/api/attachments/capabilities" && req.method === "GET") {
      json(res, 200, {
        maxBytes: attachmentStorage.maxBytes,
        maxAttachments: MAX_MESSAGE_ATTACHMENTS,
      });
      return true;
    }

    const attachmentMatch = url.pathname.match(/^\/api\/attachments\/([^/]+)$/);
    if (attachmentMatch && req.method === "GET") {
      const attachmentId = decodeURIComponent(attachmentMatch[1]);
      let attachment = accessibleAttachment(db, attachmentId, humanId);
      if (!attachment) {
        // 只读分享页：Session 已登录，凭分享 token 读取分享会话内的附件。
        const shareChannelId = channelIdForShareToken(db, url.searchParams.get("share"));
        if (shareChannelId) attachment = attachmentInChannel(db, attachmentId, shareChannelId);
      }
      if (!attachment) {
        json(res, 404, { code: "attachment_not_found", message: "Attachment is unavailable." });
        return true;
      }
      await attachmentStorage.serve(res, attachment, {
        inline: url.searchParams.get("disposition") === "inline",
      });
      return true;
    }

    if (url.pathname === "/api/events" && req.method === "GET") {
      openEvents(req, res, url, humanId);
      return true;
    }

    if (url.pathname === "/api/channels" && req.method === "GET") {
      const human = getMemberById(db, humanId);
      const channels = listChannels(db, { memberId: human.id, includeThreads: true });
      json(res, 200, { channels: channels.map((channel) => channelView(db, channel, humanId)) });
      return true;
    }

    // 全局任务中心聚合：跨「我所在的频道」列出未关闭任务，reviewable 与 web
    // TaskDetail.canReview 同口径；待我验收置顶，其余按更新时间倒序。
    if (url.pathname === "/api/tasks" && req.method === "GET") {
      const human = getMemberById(db, humanId);
      const accountRole = req.ctx?.role || "member";
      const channels = listChannels(db, { memberId: human.id });
      const all = [];
      for (const channel of channels) {
        for (const task of listChannelTasks(db, channel.id)) {
          if (task.status === "closed") continue;
          const inReview = task.status === "in_review";
          const notSelfSubmitted = !task.claimed_by_id || task.claimed_by_id !== human.id;
          const reviewable = inReview && notSelfSubmitted && (task.created_by_type === "agent"
            || task.created_by_id === human.id || accountRole === "admin"
            || (channel.owner_id && channel.owner_id === human.id));
          all.push({
            ...taskEnvelope(db, task, { viewerId: human.id, channel }),
            channelId: channel.id,
            channelName: channel.name,
            channelKind: channel.kind,
            reviewable,
            mine: task.created_by_id === human.id || task.claimed_by_id === human.id,
          });
        }
      }
      all.sort((a, b) => {
        if (a.reviewable !== b.reviewable) return a.reviewable ? -1 : 1;
        return String(b.updatedAt).localeCompare(String(a.updatedAt));
      });
      json(res, 200, {
        tasks: all,
        stats: {
          review: all.filter((task) => task.reviewable).length,
          open: all.filter((task) => task.status !== "done").length,
          total: all.length,
        },
      });
      return true;
    }

    if (url.pathname === "/api/unread" && req.method === "GET") {
      json(res, 200, unreadSummary(db, humanId));
      return true;
    }
    if (url.pathname === "/api/mentions" && req.method === "GET") {
      json(res, 200, mentionHistory(db, humanId, {
        limit: url.searchParams.get("limit"), offset: url.searchParams.get("offset"),
      }));
      return true;
    }
    const readMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/read$/);
    if (readMatch && req.method === "POST") {
      const channel = getChannelById(db, decodeURIComponent(readMatch[1]));
      if (!channel || channel.archived_at) requestError(404, "channel_not_found", "channel does not exist");
      assertChannelMember(db, channel.id, humanId);
      json(res, 200, { ok: true, lastReadSeq: markChannelRead(db, humanId, channel.id, parseJson(rawBody)?.seq) });
      return true;
    }

    if (url.pathname === "/api/channels" && req.method === "POST") {
      const body = parseJson(rawBody);
      const name = normalizeChannelName(body?.name);
      if (!validChannelName(name)) {
        badRequest("invalid_channel_name", "channel name is invalid");
      }
      if (getChannelByName(db, name, humanId)) {
        requestError(409, "channel_name_conflict", "channel name is already in use");
      }
      const description = descriptionValue(body?.description, 500);
      if (body?.agentIds !== undefined && !Array.isArray(body.agentIds)) {
        badRequest("invalid_channel_agents", "agentIds must be an array");
      }
      const agentIds = [...new Set(body?.agentIds || [])];
      for (const agentId of agentIds) {
        if (!ownAgent(db, agentId, humanId)) {
          badRequest("agent_not_found", "channel agents must be existing agents");
        }
      }
      if (body?.defaultAgentId != null && !agentIds.includes(body.defaultAgentId)) {
        badRequest("invalid_channel_default_agent", "default agent must be included in agentIds");
      }
      const avatarUrl = channelAvatarValue(body?.avatarUrl);
      const channel = withTransaction(db, () => {
        const created = createChannel(db, {
          kind: "public", name, description, ownerId: humanId,
          memberIds: [humanId, ...agentIds], defaultAgentId: body?.defaultAgentId || null,
        });
        if (avatarUrl) db.prepare("UPDATE channel SET avatar_url=? WHERE id=?").run(avatarUrl, created.id);
        return created;
      });
      json(res, 201, { channel: channelView(db, channel, humanId) });
      return true;
    }

    const channelMatch = url.pathname.match(/^\/api\/channels\/([^/]+)$/);
    if (channelMatch && (req.method === "PATCH" || req.method === "DELETE")) {
      const channel = getChannelById(db, decodeURIComponent(channelMatch[1]));
      if (!channel || channel.archived_at) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      assertChannelMember(db, channel.id, humanId);
      if (channel.owner_id && channel.owner_id !== humanId) {
        requestError(403, "channel_owner_required", "only the channel owner can manage it");
      }
      if (channel.name === ALL_CHANNEL_NAME && channel.kind === "public") {
        badRequest("system_channel_read_only", "#ALL cannot be renamed or deleted");
      }
      if (req.method === "DELETE") {
        if (!["public", "private", "dm"].includes(channel.kind)) {
          badRequest("invalid_channel_kind", "only channels and direct messages can be deleted");
        }
        db.prepare("UPDATE channel SET archived_at=? WHERE id=?").run(now(), channel.id);
        json(res, 200, { ok: true, deleted: true, channelId: channel.id });
        return true;
      }
      if (!["public", "private"].includes(channel.kind)) {
        badRequest("invalid_channel_kind", "only channels can be managed here");
      }

      const body = parseJson(rawBody);
      if (body?.name === undefined && body?.description === undefined
        && body?.agentIds === undefined && body?.defaultAgentId === undefined
        && body?.avatarUrl === undefined) {
        badRequest("channel_update_required", "name, description, avatarUrl, agentIds, or defaultAgentId is required");
      }
      let name = channel.name;
      if (body.name !== undefined) {
        name = normalizeChannelName(body.name);
        if (!validChannelName(name)) badRequest("invalid_channel_name", "channel name is invalid");
        const conflict = getChannelByName(db, name, humanId);
        if (conflict && conflict.id !== channel.id) {
          requestError(409, "channel_name_conflict", "channel name is already in use");
        }
      }
      const description = body.description === undefined
        ? channel.description
        : descriptionValue(body.description, 500);
      const avatarUrl = body.avatarUrl === undefined ? channel.avatar_url : channelAvatarValue(body.avatarUrl);
      let agentIds = null;
      const currentAgentIds = body.agentIds === undefined ? null : new Set(listChannelMembers(db, channel.id)
        .filter((member) => member.kind === "agent").map((member) => member.id));
      if (body.agentIds !== undefined) {
        if (!Array.isArray(body.agentIds)) badRequest("invalid_channel_agents", "agentIds must be an array");
        agentIds = [...new Set(body.agentIds)];
        for (const agentId of agentIds) {
          if (!currentAgentIds.has(agentId) && !ownAgent(db, agentId, humanId)) {
            badRequest("agent_not_found", "channel agents must be existing agents");
          }
        }
      }
      const defaultAgentId = body.defaultAgentId === undefined
        ? channel.default_agent_id
        : body.defaultAgentId || null;
      const nextDefaultAgentId = defaultAgentId && agentIds && !agentIds.includes(defaultAgentId)
        ? null
        : defaultAgentId;
      let membershipChanged = false;
      withTransaction(db, () => {
        db.prepare("UPDATE channel SET name=?,description=?,avatar_url=? WHERE id=?").run(name, description, avatarUrl || null, channel.id);
        if (agentIds) {
          const selected = new Set(agentIds);
          const current = currentAgentIds;
          for (const agentId of selected) {
            if (!current.has(agentId)) membershipChanged = setChannelAgentMembership(channel, agentId, true) || membershipChanged;
          }
          for (const agentId of current) {
            if (!selected.has(agentId)) membershipChanged = setChannelAgentMembership(channel, agentId, false) || membershipChanged;
          }
        }
        setChannelDefaultAgent(db, channel.id, nextDefaultAgentId);
      });
      // 批量勾选有真实增删才广播，纯改名/改默认 Agent 不触发成员重取。
      if (membershipChanged) {
        hub?.events.emit("channel.members.changed", {
          channelId: channel.id,
          parentChannelId: channel.parent_channel_id || null,
        });
      }
      const current = getChannelById(db, channel.id);
      json(res, 200, { channel: channelView(db, current, humanId), agents: channelAgentViews(channel.id) });
      return true;
    }

    const membersMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/members$/);
    if (membersMatch && (req.method === "GET" || req.method === "POST")) {
      const channel = getChannelById(db, decodeURIComponent(membersMatch[1]));
      if (!channel) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      assertChannelMember(db, channel.id, humanId);
      if (req.method === "POST") {
        if (channel.name === ALL_CHANNEL_NAME && channel.kind === "public") {
          badRequest("system_channel_membership", "#ALL membership is managed automatically");
        }
        if (!["public", "private"].includes(channel.kind)) {
          badRequest("invalid_channel_kind", "only channel memberships can be managed here");
        }
        const body = parseJson(rawBody);
        const agent = ownAgent(db, body?.agentId, humanId);
        if (!agent) badRequest("agent_not_found", "agent does not exist");
        const changed = setChannelAgentMembership(channel, agent.id, true);
        if (changed) {
          writeAudit(db, {
            actor: req.ctx?.accountId || humanId,
            action: "channel_agent_added",
            targetRef: `${channel.id}:${agent.id}`,
            reason: "member_added",
          });
          hub?.events.emit("channel.members.changed", {
            channelId: channel.id,
            parentChannelId: channel.parent_channel_id || null,
          });
        }
      }
      json(res, 200, {
        agents: channelAgentViews(channel.id),
        // 讨论室与主频道同口径：thread 成员随父频道加入/移出双向同步，
        // 人类列表供 @ 补全与成员面板使用，否则讨论室里 @ 不到任何人类。
        humans: ["public", "private", "thread"].includes(channel.kind) ? humanChannelMembers(db, channel) : [],
      });
      return true;
    }

    const memberMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/members\/([^/]+)$/);
    if (memberMatch && req.method === "DELETE") {
      const channel = getChannelById(db, decodeURIComponent(memberMatch[1]));
      if (!channel) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      assertChannelMember(db, channel.id, humanId);
      if (channel.name === ALL_CHANNEL_NAME && channel.kind === "public") {
        badRequest("system_channel_membership", "#ALL membership is managed automatically");
      }
      if (!["public", "private"].includes(channel.kind)) {
        badRequest("invalid_channel_kind", "only channel memberships can be managed here");
      }
      const agentId = decodeURIComponent(memberMatch[2]);
      let agent = ownAgent(db, agentId, humanId);
      let removalReason = "member_removed";
      // 群主治理：可移出被邀请成员带入的 Agent。只影响本频道（含线程）成员
      // 资格，Agent 本身仍归创建者；要求当前确在本频道，防止任意探测他人 Agent。
      if (!agent && channel.owner_id && channel.owner_id === humanId) {
        const member = getMemberById(db, agentId);
        const inChannel = member?.kind === "agent"
          && listChannelMembers(db, channel.id).some((item) => item.id === agentId);
        if (inChannel) {
          agent = member;
          removalReason = "owner_removed";
        }
      }
      if (!agent) badRequest("agent_not_found", "agent does not exist");
      const changed = setChannelAgentMembership(channel, agent.id, false);
      if (changed) {
        writeAudit(db, {
          actor: req.ctx?.accountId || humanId,
          action: "channel_agent_removed",
          targetRef: `${channel.id}:${agent.id}`,
          reason: removalReason,
        });
        hub?.events.emit("channel.members.changed", {
          channelId: channel.id,
          parentChannelId: channel.parent_channel_id || null,
        });
      }
      json(res, 200, { agents: channelAgentViews(channel.id) });
      return true;
    }

    const taskRouteMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/tasks(?:\/(.*))?$/);
    if (taskRouteMatch) {
      const channel = getChannelById(db, decodeURIComponent(taskRouteMatch[1]));
      if (!channel || channel.archived_at) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      const human = getMemberById(db, humanId);
      assertChannelMember(db, channel.id, human.id);
      const actor = actorFromMember(human, { accountRole: req.ctx?.role || "member" });
      const rest = taskRouteMatch[2] || "";

      const numberValue = (value) => {
        const number = Number(value);
        if (!Number.isInteger(number) || number <= 0) {
          badRequest("invalid_task_number", "task number must be a positive integer");
        }
        return number;
      };
      const requireTask = (number) => {
        const task = getTaskByNumber(db, channel.id, number);
        if (!task) requestError(404, "task_not_found", `task #${number} does not exist in this channel`);
        return task;
      };
      const requireBody = () => {
        const body = parseJson(rawBody);
        if (!body || typeof body !== "object") badRequest("invalid_body", "request body must be a JSON object");
        return body;
      };

      if (rest === "" && req.method === "GET") {
        const status = url.searchParams.get("status") || null;
        if (status && status !== "all" && !TASK_STATUSES.includes(status)) {
          badRequest("invalid_task_status", `status must be all or one of ${TASK_STATUSES.join(", ")}`);
        }
        const tasks = listChannelTasks(db, channel.id, status)
          .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
        json(res, 200, {
          tasks: tasks.map((task) => taskEnvelope(db, task, { viewerId: human.id, channel })),
          stats: {
            inReview: tasks.filter((task) => task.status === "in_review").length,
            total: tasks.length,
          },
        });
        return true;
      }

      if (rest === "from-message" && req.method === "POST") {
        const body = requireBody();
        const messageId = typeof body.messageId === "string" ? body.messageId.trim() : "";
        if (!messageId) badRequest("message_required", "messageId is required");
        const message = getMessageById(db, messageId);
        if (!message || message.channel_id !== channel.id) {
          json(res, 404, { code: "message_not_found" });
          return true;
        }
        const existing = getTaskByMessage(db, message.id);
        if (existing) {
          json(res, 200, {
            existing: true,
            task: taskEnvelope(db, existing, { viewerId: human.id, channel }),
          });
          return true;
        }
        const result = createTaskFromMessage(db, { channel, message, actor });
        emitTaskChanged(result.task, channel.kind === "thread" ? channel.parent_channel_id : null);
        json(res, 201, {
          existing: false,
          task: taskEnvelope(db, result.task, { viewerId: human.id, channel }),
        });
        return true;
      }

      const subMatch = rest.match(/^(\d+)(?:\/(claim|unclaim|assign|status|review|reopen))?$/);
      if (!subMatch) return false;
      const taskNumber = numberValue(subMatch[1]);
      const action = subMatch[2] || null;
      const parentChannelId = channel.kind === "thread" ? channel.parent_channel_id : null;

      if (!action && req.method === "GET") {
        const task = requireTask(taskNumber);
        json(res, 200, {
          task: taskEnvelope(db, task, { viewerId: human.id, channel }),
          events: taskHistory(db, task).events,
        });
        return true;
      }

      if (!action && req.method === "DELETE") {
        deleteTask(db, { channel, taskNumber, actor });
        // 软删后任务已不可读（TASK_SELECT 过滤 deleted_at），不再广播 task.changed。
        json(res, 200, { ok: true, taskNumber });
        return true;
      }

      if (action === "claim" && req.method === "POST") {
        const task = requireTask(taskNumber);
        const result = claimTask(db, { task, actor });
        // done/closed 不可认领：与状态机同口径返回 409，且不广播。
        if (result.code) requestError(409, result.code, result.reason);
        const current = getTaskByNumber(db, channel.id, taskNumber);
        emitTaskChanged(current, parentChannelId);
        json(res, 200, {
          ...result,
          task: taskEnvelope(db, current, { viewerId: human.id, channel }),
        });
        return true;
      }

      if (action === "unclaim" && req.method === "POST") {
        unclaimTask(db, { channel, taskNumber, actor });
        const task = getTaskByNumber(db, channel.id, taskNumber);
        emitTaskChanged(task, parentChannelId);
        json(res, 200, { ok: true, taskNumber, task: taskEnvelope(db, task, { viewerId: human.id, channel }) });
        return true;
      }

      if (action === "assign" && req.method === "POST") {
        const body = requireBody();
        const assignee = body.assignee === undefined ? null : body.assignee;
        if (assignee !== null && typeof assignee !== "string") {
          badRequest("invalid_assignee", "assignee must be an @handle or null");
        }
        const result = assignTask(db, { channel, taskNumber, assignee, actor });
        const task = getTaskByNumber(db, channel.id, taskNumber);
        emitTaskChanged(task, parentChannelId);
        json(res, 200, { ...result, task: taskEnvelope(db, task, { viewerId: human.id, channel }) });
        return true;
      }

      if (action === "status" && req.method === "POST") {
        const body = requireBody();
        const result = updateTaskStatus(db, {
          channel, taskNumber, status: body.status, comment: body.comment, actor,
        });
        const task = getTaskByNumber(db, channel.id, taskNumber);
        emitTaskChanged(task, parentChannelId);
        json(res, 200, { ...result, task: taskEnvelope(db, task, { viewerId: human.id, channel }) });
        return true;
      }

      if (action === "review" && req.method === "POST") {
        const body = requireBody();
        const result = reviewTask(db, {
          channel, taskNumber, decision: body.decision, reason: body.reason, comment: body.comment, actor,
        });
        const receipt = await appendTaskReviewReceipt(result.task, {
          reviewer: human, decision: body.decision, reason: result.reason,
        });
        emitTaskChanged(result.task, parentChannelId);
        json(res, 200, {
          ok: true,
          decision: body.decision,
          task: taskEnvelope(db, result.task, { viewerId: human.id, channel }),
          event: result.event,
          receipt: receipt ? toHumanMessage(db, receipt) : null,
        });
        return true;
      }

      if (action === "reopen" && req.method === "POST") {
        const body = requireBody();
        reopenTask(db, { channel, taskNumber, reason: body.reason, actor });
        const task = getTaskByNumber(db, channel.id, taskNumber);
        emitTaskChanged(task, parentChannelId);
        json(res, 200, { ok: true, taskNumber, task: taskEnvelope(db, task, { viewerId: human.id, channel }) });
        return true;
      }

      return false;
    }

    const dmMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/dm$/);
    if (dmMatch && req.method === "POST") {
      const agent = ownAgent(db, decodeURIComponent(dmMatch[1]), humanId);
      if (!agent) {
        json(res, 404, { code: "agent_not_found" });
        return true;
      }
      const channel = ensureDm(db, humanId, agent.id);
      json(res, 200, { channel: channelView(db, channel, humanId) });
      return true;
    }

    const modelsMatch = url.pathname.match(/^\/api\/computers\/([^/]+)\/runtimes\/([^/]+)\/models$/);
    if (modelsMatch && req.method === "GET") {
      const computer = visibleComputer(db, decodeURIComponent(modelsMatch[1]), humanId);
      if (!computer) {
        json(res, 404, { code: "computer_not_found" });
        return true;
      }
      const runtime = decodeURIComponent(modelsMatch[2]);
      if (!parseRuntimes(computer).includes(runtime)) {
        badRequest("invalid_runtime", "runtime was not reported by the selected machine");
      }
      if (runtime === "cloudagent") {
        const modelId = config.cloudAgent.model || "default";
        json(res, 200, {
          machineId: computer.id,
          runtime,
          requestId: null,
          outcome: { kind: "live", retryable: false },
          models: [{ id: modelId, label: "Devix 默认模型", default: true }],
          default: modelId,
        });
        return true;
      }
      if (runtime === "fam") {
        // FAM 的 model 字段即 FAM agent_code；默认取 FAM_AGENT_CODE。
        const modelId = config.fam.agentCode || "default";
        json(res, 200, {
          machineId: computer.id,
          runtime,
          requestId: null,
          outcome: { kind: "live", retryable: false },
          models: [{ id: modelId, label: `FAM 托管 agent（${modelId}）`, default: true }],
          default: modelId,
        });
        return true;
      }

      const configuredCodexModels = runtime === "codex" && computer.id === config.machineId
        ? readCodexModels(codexConfigPath)
        : null;
      json(res, 200, configuredCodexModels
        ? {
            machineId: computer.id,
            runtime,
            requestId: null,
            outcome: { kind: "live", retryable: false },
            ...configuredCodexModels,
          }
        : await hub.detectRuntimeModels(computer.id, runtime));
      return true;
    }

    // Web 一键升级：校验权限/发布包/在线后 fire-and-forget 下发，
    // 进度与终态经 SSE machine.upgrade 推送，HTTP 立即 202 返回。
    const upgradeMatch = url.pathname.match(/^\/api\/computers\/([^/]+)\/upgrade$/);
    if (upgradeMatch && req.method === "POST") {
      const computer = visibleComputer(db, decodeURIComponent(upgradeMatch[1]), humanId);
      if (!computer) {
        json(res, 404, { code: "computer_not_found" });
        return true;
      }
      const role = req.ctx?.role || "admin";
      if (!computer.owner_id && role !== "admin") {
        json(res, 403, { code: "computer_owner_required", message: "shared machines can only be upgraded by an admin" });
        return true;
      }
      if (isVirtualComputer(computer)) {
        badRequest("cloud_computer_protected", "server-managed virtual machines cannot be upgraded");
      }
      const version = latestReleaseVersion();
      if (!version) {
        json(res, 409, { code: "release_not_found" });
        return true;
      }
      const runtime = hub.snapshot().computers.find((item) => item.id === computer.id);
      if (!runtime?.ready) {
        json(res, 409, { code: "machine_offline" });
        return true;
      }
      void hub.requestComputerUpgrade(computer.id, version);
      json(res, 202, { ok: true, computerId: computer.id, version });
      return true;
    }

    const installMatch = url.pathname.match(/^\/api\/computers\/([^/]+)\/install\.sh$/);
    if (installMatch && (req.method === "GET" || req.method === "HEAD")) {
      // 免登录能力 URL（机器 id 不可猜）：目标机 curl 自举时没有会话，
      // 故不按 owner 校验；脚本不含凭证，attach 仍需机器密钥。
      const computer = getComputerById(db, decodeURIComponent(installMatch[1]));
      if (!computer) {
        json(res, 404, { code: "computer_not_found" });
        return true;
      }
      // 生成时快照版本与双平台校验值，脚本内无需解析 JSON。
      let version = null;
      let targets = null;
      try {
        const rootManifest = JSON.parse(await fs.promises.readFile(path.join(releaseDir, "manifest.json"), "utf8"));
        version = typeof rootManifest?.version === "string" ? rootManifest.version : null;
        if (version && /^[\w.-]+$/.test(version)) {
          const versionManifest = JSON.parse(await fs.promises.readFile(
            path.join(releaseDir, version, "manifest.json"), "utf8",
          ));
          targets = versionManifest?.targets || null;
        } else {
          version = null;
        }
      } catch {
        version = null;
        targets = null;
      }
      const mac = targets?.["darwin-arm64"];
      const linux = targets?.["linux-x64"];
      const targetReady = (t) => t && typeof t.file === "string" && /^[\w.-]+$/.test(t.file)
        && typeof t.sha256 === "string" && /^[0-9a-f]{64}$/.test(t.sha256)
        && Number.isInteger(t.size) && t.size > 0;
      if (!version || !targetReady(mac) || !targetReady(linux)) {
        json(res, 404, { code: "release_not_found" });
        return true;
      }
      const script = renderInstallScript({
        publicUrl,
        serverSlug: config.serverSlug,
        machineName: computer.name,
        machineId: computer.id,
        version,
        targets,
      });
      res.writeHead(200, {
        "Content-Type": "text/x-shellscript; charset=utf-8",
        "Content-Disposition": `attachment; filename="install-agora-${computer.id}.sh"`,
        "Cache-Control": "no-store",
      });
      if (req.method === "HEAD") {
        res.end();
        return true;
      }
      res.end(script);
      return true;
    }

    if (url.pathname === "/api/onboarding/state" && req.method === "GET") {
      json(res, 200, onboardingState(db, humanId));
      return true;
    }

    if (url.pathname === "/api/onboarding/computer" && req.method === "POST") {
      const body = parseJson(rawBody) || {};
      const result = createOnboardingComputer(db, humanId, { name: body.name });
      hub.events.emit("machine.status", computerView(result.computer));
      json(res, result.reused ? 200 : 201, {
        computer: computerResourceView(db, result.computer, {}, publicUrl, latestReleaseVersion()),
        reused: result.reused,
        installCommand: installCommand(result.computer, publicUrl),
        installScriptUrl: installScriptUrl(result.computer, publicUrl),
      });
      return true;
    }

    if (url.pathname === "/api/onboarding/template" && req.method === "POST") {
      const body = parseJson(rawBody) || {};
      const result = createOnboardingTemplate({
        db,
        hub,
        humanId,
        templateKey: typeof body.templateKey === "string" ? body.templateKey.trim() : "",
        computerId: typeof body.computerId === "string" ? body.computerId : "",
        runtime: typeof body.runtime === "string" ? body.runtime.trim() : "",
        model: typeof body.model === "string" ? body.model.trim() : "",
      });
      syncGeneralMembers(db, humanId);
      json(res, result.reused ? 200 : 201, {
        channel: channelView(db, result.channel, humanId),
        agents: channelAgentViews(result.channel.id),
        templateKey: result.templateKey,
        reused: result.reused,
        startResult: result.startResult,
      });
      return true;
    }

    if (url.pathname === "/api/computers" && req.method === "GET") {
      json(res, 200, { computers: computerViews(humanId) });
      return true;
    }

    if (url.pathname === "/api/computers" && req.method === "POST") {
      const body = parseJson(rawBody);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      if (!validComputerName(name)) badRequest("invalid_computer_name", "machine name is invalid");
      if (getComputerByName(db, name)) {
        requestError(409, "computer_name_conflict", "machine name is already in use");
      }
      const computer = createPendingComputer(db, name, { ownerId: humanId });
      hub.events.emit("machine.status", computerView(computer));
      json(res, 201, {
        computer: computerResourceView(db, computer, {}, publicUrl, latestReleaseVersion()),
        attach: {
          command: attachCommand(computer, publicUrl),
          startCommand: "agora-computer start",
          loginCommand: `agora-computer login --server-url ${publicUrl}`,
          installCommand: installCommand(computer, publicUrl),
          installScriptUrl: installScriptUrl(computer, publicUrl),
        },
      });
      return true;
    }

    if (url.pathname === "/api/agents" && req.method === "GET") {
      json(res, 200, { agents: agentViews(humanId) });
      return true;
    }

    if (url.pathname === "/api/agents" && req.method === "POST") {
      const body = parseJson(rawBody);
      const name = typeof body?.name === "string" ? body.name.trim() : "";
      const runtime = typeof body?.runtime === "string" ? body.runtime.trim() : "";
      const model = typeof body?.model === "string" ? body.model.trim() : "";
      const computer = visibleComputer(db, body?.computerId || null, humanId);
      if (!validUnicodeName(name) || name.toLowerCase() === "all") {
        badRequest("invalid_agent_name", "agent name is invalid or reserved");
      }
      if (getMemberByHandle(db, name, humanId)) {
        requestError(409, "agent_name_conflict", "agent name is already in use");
      }
      if (!computer) badRequest("computer_not_found", "machine does not exist");
      if (!parseRuntimes(computer).includes(runtime)) {
        badRequest("invalid_runtime", "runtime was not reported by the selected machine");
      }
      if (!model || model.length > 128) badRequest("invalid_model", "model is required");
      const description = descriptionValue(body?.description, 4000, { required: true });
      const displayName = typeof body?.displayName === "string" && body.displayName.trim()
        ? body.displayName.trim()
        : name;
      if (displayName.length > 128) badRequest("invalid_display_name", "display name is too long");
      // 头像仅收预设白名单；缺省默认 agora_logo2。
      const avatarUrl = agentAvatarValue(body?.avatarUrl);
      // per-agent 云凭证（可选）：提供即校验；不提供则回退 env，缺失的
      // 报错下沉到 agent 启动（设计 D4）。
      const credentialInput = isCloudRuntime(runtime) && body?.cloudCredential !== undefined
        ? normalizeCredentialInput(runtime, body.cloudCredential, { creating: true })
        : null;
      const member = withAgentDisplayNameValidation(db, { name, displayName, creatorId: humanId }, () => {
        const created = upsertMember(db, {
          kind: "agent",
          name,
          displayName,
          description,
          runtime,
          model,
          computerId: computer.id,
          creatorId: humanId,
          credentialKey: `sk_agent_${crypto.randomBytes(28).toString("hex")}`,
        });
        db.prepare("UPDATE member SET avatar_url=? WHERE id=?").run(avatarUrl, created.id);
        syncGeneralMembers(db, humanId);
        if (credentialInput) saveCloudCredential(db, created.id, runtime, credentialInput);
        return created;
      });
      const startResult = body?.startImmediately
        ? hub.startAgents([member], {}, { strict: true })
        : null;
      const current = getMemberById(db, member.id);
      const runtimeState = hub.snapshot().agents.find((agent) => agent.id === member.id);
      json(res, 201, {
        agent: agentView(current, runtimeState, computer, cloudCredentialView(db, current)),
        startResult,
      });
      return true;
    }

    // 草稿凭证探测（设计 D4）：只读验证，不落库；secret 留空且带 agentId
    // 时用已存凭证（编辑态免重填）。响应永不回显 secret。
    if (url.pathname === "/api/cloud-credential/probe" && req.method === "POST") {
      const body = parseJson(rawBody);
      const runtime = typeof body?.runtime === "string" ? body.runtime.trim() : "";
      if (!isCloudRuntime(runtime)) badRequest("invalid_runtime", "runtime must be cloudagent or fam");
      const member = body?.agentId ? ownAgent(db, String(body.agentId), humanId) : null;
      if (body?.agentId && !member) requestError(404, "agent_not_found", "agent does not exist");
      const storedRow = member ? getCloudCredential(db, member.id) : null;
      const stored = storedRow?.runtime === runtime ? storedRow : null;
      const pick = (value, storedValue, envValue) => {
        const trimmed = typeof value === "string" ? value.trim() : "";
        return trimmed || storedValue || envValue || "";
      };
      // FAM 环境选择（daily/prod）→ 写死地址；显式 baseUrl 优先（API 兼容）。
      const envChoice = typeof body?.env === "string" ? body.env.trim() : "";
      if (runtime === "fam" && envChoice && !FAM_ENV_BASE_URLS[envChoice]) {
        badRequest("invalid_cloud_credential", "env must be daily or prod");
      }
      const baseUrl = (runtime === "fam" && envChoice
        ? FAM_ENV_BASE_URLS[envChoice]
        : pick(body?.baseUrl, stored?.base_url,
          runtime === "fam" ? (config.fam.baseUrl || FAM_ENV_BASE_URLS.daily) : config.cloudAgent.baseUrl)
      ).replace(/\/+$/, "");
      const secret = pick(body?.secret, stored?.secret,
        runtime === "fam" ? config.fam.jwt : config.cloudAgent.token);
      const userId = pick(body?.userId, stored?.user_id, config.fam.userId);
      const agentCode = (typeof body?.agentCode === "string" && body.agentCode.trim())
        || (member?.model && member.model !== "default" ? member.model : "")
        || config.fam.agentCode || "";
      const result = await probeCloudCredential({ runtime, baseUrl, secret, userId, agentCode });
      json(res, 200, result);
      return true;
    }

    const agentMatch = url.pathname.match(/^\/api\/agents\/([^/]+)$/);
    if (agentMatch && (req.method === "PATCH" || req.method === "DELETE")) {
      const member = ownAgent(db, decodeURIComponent(agentMatch[1]), humanId);
      if (!member) {
        json(res, 404, { code: "agent_not_found" });
        return true;
      }
      if (req.method === "DELETE") {
        let stopSent = false;
        if (hub.isStarted(member.id)) {
          const result = hub.stopAgents([member], { strict: true });
          stopSent = result.sent === 1;
          if (!stopSent) requestError(409, "agent_stop_required", "running agent could not be stopped");
        }
        withTransaction(db, () => {
          const timestamp = now();
          db.prepare("UPDATE member SET deleted_at=?,status='inactive' WHERE id=?").run(timestamp, member.id);
          db.prepare("UPDATE channel_member SET left_at=? WHERE member_id=? AND left_at IS NULL")
            .run(timestamp, member.id);
          db.prepare("UPDATE channel SET default_agent_id=NULL WHERE default_agent_id=?").run(member.id);
          syncGeneralMembers(db, humanId);
        });
        json(res, 200, { ok: true, deleted: true, stopSent, agentId: member.id });
        return true;
      }

      const body = parseJson(rawBody);
      if (body?.name !== undefined && body.name !== member.name) {
        badRequest("agent_name_immutable", "internal agent name cannot be changed");
      }
      const displayName = body?.displayName === undefined
        ? member.display_name || member.name
        : typeof body.displayName === "string" ? body.displayName.trim() : "";
      if (!displayName || displayName.length > 128) {
        badRequest("invalid_display_name", "display name is required and must be at most 128 characters");
      }
      const description = body?.description === undefined
        ? member.description
        : descriptionValue(body.description, 4000);
      const computer = body?.computerId === undefined
        ? getComputerById(db, member.computer_id)
        : getComputerById(db, body.computerId);
      if (!computer) badRequest("computer_not_found", "machine does not exist");
      const runtime = body?.runtime === undefined
        ? member.runtime
        : typeof body.runtime === "string" ? body.runtime.trim() : "";
      if ((body?.runtime !== undefined || body?.computerId !== undefined)
        && !parseRuntimes(computer).includes(runtime)) {
        badRequest("invalid_runtime", "runtime was not reported by the selected machine");
      }
      if (computer.id !== member.computer_id && hub.isStarted(member.id)) {
        badRequest("agent_stop_required", "stop the agent before changing its machine");
      }
      const model = body?.model === undefined
        ? member.model
        : typeof body.model === "string" ? body.model.trim() : "";
      if (!model || model.length > 128) badRequest("invalid_model", "model is required");
      // 头像缺省不动；显式提供仅收预设白名单（null/空串回落默认）。
      const avatarUrl = body?.avatarUrl === undefined ? member.avatar_url : agentAvatarValue(body.avatarUrl);
      // 凭证变更：缺省不动；null 删除（回退 env）；对象逐字段合并（留空保持）。
      const existingCredential = getCloudCredential(db, member.id);
      let credentialChanged = false;
      let nextCredential = undefined; // undefined=不动；null=删除；对象=保存
      if (!isCloudRuntime(runtime)) {
        if (existingCredential) nextCredential = null;
      } else if (body?.cloudCredential === null) {
        if (existingCredential) nextCredential = null;
      } else if (body?.cloudCredential !== undefined) {
        nextCredential = normalizeCredentialInput(runtime, body.cloudCredential, {
          existing: existingCredential?.runtime === runtime ? existingCredential : null,
          creating: false,
        });
      } else if (existingCredential && existingCredential.runtime !== runtime) {
        // 云端 runtime 互转且未携凭证：旧 runtime 的行不适用，删除回退 env。
        nextCredential = null;
      }
      if (nextCredential === null) {
        credentialChanged = Boolean(existingCredential);
      } else if (nextCredential) {
        credentialChanged = !existingCredential
          || existingCredential.runtime !== runtime
          || existingCredential.base_url !== nextCredential.baseUrl
          || existingCredential.secret !== nextCredential.secret
          || existingCredential.user_id !== nextCredential.userId;
      }
      withAgentDisplayNameValidation(db, {
        name: member.name,
        displayName,
        excludeId: member.id,
        creatorId: humanId,
      }, () => {
        db.prepare(
          "UPDATE member SET display_name=?,mention_key=?,description=?,runtime=?,model=?,computer_id=?,avatar_url=? WHERE id=?",
        ).run(
          displayName,
          normalizeMentionKey(displayName),
          description,
          runtime,
          model,
          computer.id,
          avatarUrl,
          member.id,
        );
        if (nextCredential === null) deleteCloudCredential(db, member.id);
        else if (nextCredential) saveCloudCredential(db, member.id, runtime, nextCredential);
      });
      const current = getMemberById(db, member.id);
      const runtimeState = hub.snapshot().agents.find((agent) => agent.id === member.id);
      const restartRequired = hub.isStarted(member.id) && (
        description !== member.description || runtime !== member.runtime || model !== member.model
        || credentialChanged
      );
      json(res, 200, {
        agent: agentView(current, runtimeState, computer, cloudCredentialView(db, current)),
        restartRequired,
      });
      return true;
    }

    const agentControlMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/(start|stop)$/);
    if (agentControlMatch && req.method === "POST") {
      const member = ownAgent(db, decodeURIComponent(agentControlMatch[1]), humanId);
      if (!member) {
        json(res, 404, { code: "agent_not_found" });
        return true;
      }
      const action = agentControlMatch[2];
      const result = action === "start"
        ? hub.startAgents([member], {}, { strict: true })
        : hub.stopAgents([member], { strict: true });
      const current = getMemberById(db, member.id);
      const runtimeState = hub.snapshot().agents.find((agent) => agent.id === member.id);
      json(res, 200, {
        ok: true,
        sent: result.sent === 1,
        agent: agentView(current, runtimeState, getComputerById(db, member.computer_id), cloudCredentialView(db, current)),
      });
      return true;
    }

    // The drawer previews the exact same evidence-backed draft the POST would
    // send, so the wording has a single source of truth on the server.
    const nudgeDraftMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/nudge-draft$/);
    if (nudgeDraftMatch && req.method === "GET") {
      const member = ownAgent(db, decodeURIComponent(nudgeDraftMatch[1]), humanId);
      if (!member) {
        json(res, 404, { code: "agent_not_found" });
        return true;
      }
      json(res, 200, {
        ok: true,
        agentId: member.id,
        draft: buildNudgeDraft(board ? board.agentSnapshot(member.id) : null),
      });
      return true;
    }

    const nudgeMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/nudge$/);
    if (nudgeMatch && req.method === "POST") {
      const member = ownAgent(db, decodeURIComponent(nudgeMatch[1]), humanId);
      if (!member) {
        json(res, 404, { code: "agent_not_found" });
        return true;
      }
      const body = parseJson(rawBody);
      const human = getMemberById(db, humanId);
      // The destination is always explicit: either the caller names a channel or
      // the nudge goes to the private DM. There is no implicit "best guess"
      // channel, so a nudge can never land somewhere the user did not choose.
      let channel;
      if (body?.channelId) {
        channel = getChannelById(db, String(body.channelId));
        if (!channel) {
          json(res, 404, { code: "channel_not_found" });
          return true;
        }
        assertChannelMember(db, channel.id, human.id);
        assertChannelMember(db, channel.id, member.id);
        assertHumanNotMuted(db, channel, human.id);
      } else {
        channel = ensureDm(db, human.id, member.id);
      }
      const draft = buildNudgeDraft(board ? board.agentSnapshot(member.id) : null);
      const content = typeof body?.content === "string" && body.content.trim() ? body.content : draft;
      if (!content.trim()) badRequest("content_required", "content must not be empty");
      const { message, duplicate, thread, summary } = appendHumanMessage(db, {
        channel,
        senderId: human.id,
        senderType: "human",
        content,
        mentionIds: channel.kind === "dm" ? undefined : [member.id],
        idempotencyKey: req.headers["idempotency-key"] || body?.idempotencyKey || null,
      });
      let deliveries = [];
      let gateReleased = 0;
      if (!duplicate) {
        if (summary) hub.noteMessage(summary);
        // A human speaking is the release signal: clear the gate down-family
        // and deliver the parked decisions before routing the new message, so
        // agents wake with the oldest owed work first (delivery queue is
        // seq-ordered).
        gateReleased = (await fanout.releaseGates?.(channel.id))?.length || 0;
        deliveries = await fanout(message);
      }
      json(res, duplicate ? 200 : 201, {
        ok: true,
        duplicate,
        draft,
        message: toHumanMessage(db, message),
        channel: channelView(db, channel, humanId),
        thread: thread ? channelView(db, thread, humanId) : null,
        fanout: deliveries,
        route: deliveries.decision || null,
        gateReleased,
      });
      return true;
    }

    const restartMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/restart$/);
    if (restartMatch && req.method === "POST") {
      const member = ownAgent(db, decodeURIComponent(restartMatch[1]), humanId);
      if (!member) {
        json(res, 404, { code: "agent_not_found" });
        return true;
      }
      if (typeof hub.restartAgent !== "function") {
        requestError(503, "restart_unavailable", "agent restart is unavailable");
      }
      // A sent control frame proves nothing about whether the process came back
      // up, so this waits for the daemon receipt and reports the real outcome.
      const result = await hub.restartAgent(member);
      const current = getMemberById(db, member.id);
      const runtimeState = hub.snapshot().agents.find((agent) => agent.id === member.id);
      const ok = result?.ok !== false && result?.started === true;
      json(res, ok ? 200 : 502, {
        ok,
        sent: result?.sent === true,
        started: result?.started === true,
        state: result?.state || runtimeState?.lifecycleState || null,
        error: result?.error || null,
        ...(ok ? {} : {
          code: "restart_failed",
          message: result?.error || "agent did not come back up",
        }),
        agent: agentView(current, runtimeState, getComputerById(db, member.computer_id), cloudCredentialView(db, current)),
      });
      return true;
    }

    const recipientMatch = url.pathname.match(/^\/api\/messages\/([^/]+)\/recipients$/);
    if (recipientMatch && req.method === "POST") {
      const message = getMessageById(db, decodeURIComponent(recipientMatch[1]));
      if (!message) {
        json(res, 404, { code: "message_not_found" });
        return true;
      }
      assertChannelMember(db, message.channel_id, humanId);
      const body = parseJson(rawBody);
      if (typeof fanout.selectRecipient !== "function") badRequest("route_selection_unavailable", "manual selection is unavailable");
      const deliveries = await fanout.selectRecipient(message, body?.agentId);
      json(res, 200, { ok: true, message: toHumanMessage(db, message), fanout: deliveries });
      return true;
    }

    const threadMatch = url.pathname.match(/^\/api\/messages\/([^/]+)\/thread$/);
    if (threadMatch && req.method === "POST") {
      const message = getMessageById(db, decodeURIComponent(threadMatch[1]));
      if (!message) {
        json(res, 404, { code: "message_not_found" });
        return true;
      }
      if (message.channel_kind === "thread") {
        badRequest("nested_thread_not_allowed", "a thread reply cannot create another thread");
      }
      assertChannelMember(db, message.channel_id, humanId);
      const { thread, rootMessage } = ensureThreadForMessage(db, message);
      json(res, 200, {
        thread: channelView(db, thread, humanId),
        rootMessage: toHumanMessage(db, rootMessage),
      });
      return true;
    }

    // Human override: "resume the relay" without writing a message. Clears the
    // gate down-family and releases held decisions, the same path a human
    // reply takes. The escape hatch for a mistakenly declared awaitHuman.
    const gateReleaseMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/gate\/release$/);
    if (gateReleaseMatch && req.method === "POST") {
      const channel = getChannelById(db, decodeURIComponent(gateReleaseMatch[1]));
      if (!channel) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      assertChannelMember(db, channel.id, humanId);
      if (typeof fanout.releaseGates !== "function") {
        badRequest("gate_release_unavailable", "gate release requires routed fanout");
      }
      const released = await fanout.releaseGates(channel.id);
      json(res, 200, {
        ok: true,
        gateReleased: released.length,
        decisions: released.map((deliveries) => deliveries.decision || null).filter(Boolean),
      });
      return true;
    }

    // Must stay above the /messages fallthrough below, which returns false for
    // any other path and would otherwise swallow this route.
    const filesMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/files$/);
    if (filesMatch && req.method === "GET") {
      const channel = getChannelById(db, decodeURIComponent(filesMatch[1]));
      if (!channel) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      assertChannelMember(db, channel.id, humanId);
      const page = listChannelFiles(db, channel.id, humanId, {
        query: url.searchParams.get("q"),
        type: url.searchParams.get("type"),
        uploaderId: url.searchParams.get("uploaderId"),
        before: url.searchParams.get("before"),
        beforeId: url.searchParams.get("beforeId"),
        limit: url.searchParams.get("limit"),
      });
      json(res, 200, { ...page, channel: channelView(db, channel, humanId) });
      return true;
    }

    const match = url.pathname.match(/^\/api\/channels\/([^/]+)\/messages$/);
    if (!match || (req.method !== "GET" && req.method !== "POST")) return false;
    const channel = getChannelById(db, decodeURIComponent(match[1]));
    if (!channel) {
      json(res, 404, { code: "channel_not_found" });
      return true;
    }
    const human = getMemberById(db, humanId);
    assertChannelMember(db, channel.id, human.id);

    if (req.method === "GET") {
      const page = listMessages(db, channel.id, {
        before: url.searchParams.get("before"),
        after: url.searchParams.get("after"),
        around: url.searchParams.get("around"),
        limit: url.searchParams.get("limit"),
      });
      const rootMessage = channel.kind === "thread" && channel.root_message_id
        ? getMessageById(db, channel.root_message_id)
        : null;
      json(res, 200, {
        ...page,
        channel: channelView(db, channel, humanId),
        rootMessage: rootMessage && rootMessage.channel_id !== channel.id
          ? toHumanMessage(db, rootMessage)
          : null,
        messages: page.messages.map((message) => toHumanMessage(db, message)),
      });
      return true;
    }

    const body = parseJson(rawBody);
    // 禁言只拦发言，不拦读取：GET 历史在上面已放行。
    assertHumanNotMuted(db, channel, human.id);
    const content = typeof body?.content === "string" ? body.content : "";
    const attachmentIds = validateMessageAttachments(db, {
      uploaderAgentId: human.id,
      channelId: channel.id,
      threadId: channel.kind === "thread" ? channel.id : undefined,
      rootMessageId: channel.kind === "thread" ? channel.root_message_id : undefined,
      attachmentIds: body?.attachmentIds,
    });
    if (!content.trim() && !attachmentIds.length) {
      badRequest("content_required", "content must not be empty");
    }
    if (body?.mentionIds !== undefined && !Array.isArray(body.mentionIds)) {
      badRequest("invalid_mentions", "mentionIds must be an array");
    }
    const mentionIds = body?.mentionIds === undefined ? undefined : [...new Set(body.mentionIds)];
    if (mentionIds) {
      const agents = new Set(listChannelMembers(db, channel.id)
        .filter((member) => member.kind === "agent").map((member) => member.id));
      if (mentionIds.some((id) => typeof id !== "string" || !agents.has(id))) {
        badRequest("invalid_mentions", "mentions must reference agents in this channel");
      }
    }
    const idempotencyKey = req.headers["idempotency-key"] || body.idempotencyKey || null;
    const { message, duplicate, thread, summary } = appendHumanMessage(db, {
      channel,
      senderId: human.id,
      senderType: "human",
      content,
      mentionIds,
      attachmentIds,
      idempotencyKey,
    });
    let deliveries = [];
    let gateReleased = 0;
    if (!duplicate) {
      if (summary) hub.noteMessage(summary);
      // Human reply = release signal (down-family). Parked decisions deliver
      // first so the waking agents see the oldest work before the new message.
      gateReleased = (await fanout.releaseGates?.(channel.id))?.length || 0;
      deliveries = await fanout(message);
    }
    json(res, duplicate ? 200 : 201, {
      ok: true,
      duplicate,
      message: toHumanMessage(db, message),
      thread: thread ? channelView(db, thread, humanId) : null,
      summary: summary ? toHumanMessage(db, summary) : null,
      fanout: deliveries,
      route: deliveries.decision || null,
      gateReleased,
    });
    return true;
  };

  handle.close = () => {
    for (const client of [...clients]) {
      client.cleanup();
      client.res.end();
    }
  };
  return handle;
}
