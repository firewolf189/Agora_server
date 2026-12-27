import { EventEmitter } from "node:events";
import { listChannelMembers } from "./channels.js";
import { getComputerById } from "./computers.js";
import { now } from "./db.js";
import { getMemberById } from "./members.js";
import { mentionIdsFromMessage, parseMentions } from "./mentions.js";
import { classifyModelError } from "./modelErrors.js";

// Every number on the activity board is derived from server-side evidence:
// daemon activity frames, persisted deliveries and persisted messages. Agents
// never self-report a percentage, an ETA or a "progress" value, because a busy
// heartbeat is not progress.
export const ACTIVITY_THRESHOLDS = {
  silenceMs: 15 * 60 * 1000,
  backlogMs: 10 * 60 * 1000,
  spinCount: 5,
  spinWindowMs: 2 * 60 * 1000,
  heartbeatGapMs: 3 * 60 * 1000,
  cooldownMs: 5 * 60 * 1000,
  // How long a delivered message may sit without producing a single action or
  // channel reply before the delivery→wake-up chain itself becomes the suspect.
  wakeMs: 10 * 60 * 1000,
  // How recent a concrete action frame (or a tool's own liveness heartbeat) must
  // be for the session to count as working. A live process, a queued inbox or an
  // attention signal alone never means work is happening.
  actionFreshMs: 3 * 60 * 1000,
};

export const SIGNAL_KINDS = ["silent", "backlog", "spinning", "stalled", "unobserved", "unwoken"];

const STALL_KINDS = new Set([
  "runtime_stalled",
  "runtime_crashed",
  "runtime_unavailable",
  "stalled_recovery",
  "computer_operation_failed",
]);
const RUNTIME_ERROR_KINDS = new Set(["runtime_error", "runtime_interrupted", "runtime_reconnecting"]);
// Control-plane "hold" statuses: the runtime is awake and retrying, but it is
// not performing work. A session parked in such a loop reads as neither working
// nor idle, so the band can say exactly what it is doing instead of guessing.
const HOLD_KINDS = new Set(["freshness_hold", "compaction_stale", "review_stale"]);
// Frames that only describe the transport/runtime envelope. They must not break
// an action run and must never be counted as work performed.
// Classified against the daemon's own AGENT_ACTIVITY_DETAIL_KINDS enum: everything
// here is either a lifecycle marker, a streaming boundary, a control-plane hold or
// an unclassified display row. What stays out of this set is concrete work
// (running_command, checking_messages, reviewing_changes, compacting_context,
// tool_started, subagent_activity) plus the fault kinds, which are rare and worth
// seeing in the timeline next to the stalled signal.
const NEUTRAL_KINDS = new Set([
  "",
  "none",
  "idle",
  "ready",
  "starting",
  "started",
  "runtime_starting",
  "stopping",
  "stopped",
  "message_received",
  "freshness_hold",
  "slock_action",
  "system_message",
  "thinking_started",
  "thinking_end",
  "model_request_started",
  "model_response_started",
  "tool_end",
  "runtime_progress",
  "compaction_finished",
  "compaction_stale",
  "review_finished",
  "review_stale",
  "runtime_reconnecting",
  "runtime_interrupted",
  "machine_disconnected",
  "computer_started",
  "computer_restarted",
  "computer_upgraded",
  "computer_operation_failed",
  "daemon_activity",
  "external_activity",
  "synthetic_repair",
  "other",
]);
const START_KINDS = new Set([
  "tool_started",
  "running_command",
  "checking_messages",
  "reviewing_changes",
  "compacting_context",
  "subagent_activity",
]);

function ms(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : null;
}

function iso(value) {
  return value == null ? null : new Date(value).toISOString();
}

function preview(content, limit = 160) {
  const text = String(content ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function channelLabel(row) {
  if (row.channel_kind === "thread") return `#${row.parent_name || row.channel_name}:${row.short_id}`;
  if (row.channel_kind === "dm") return "私信";
  return `#${row.channel_name}`;
}

function normalizeFrame(frame) {
  const entries = Array.isArray(frame?.entries) ? frame.entries.filter(Boolean) : [];
  const tool = [...entries].reverse().find((entry) => typeof entry.toolName === "string" && entry.toolName);
  const status = [...entries].reverse().find((entry) => entry.kind === "status");
  const observedAt = Number(frame?.observedAtMs);
  const text = entries
    .filter((entry) => entry.kind === "text" && typeof entry.text === "string")
    .map((entry) => entry.text)
    .join(" ")
    .trim();
  return {
    at: Number.isFinite(observedAt) && observedAt > 0 ? observedAt : (ms(frame?.observedAt) ?? Date.now()),
    detailKind: String(frame?.detailKind || status?.detailKind || ""),
    detail: String(frame?.detail || status?.detail || ""),
    activityKind: frame?.activityKind || status?.activity || null,
    entryKind: tool?.kind || null,
    toolName: tool?.toolName || null,
    target: typeof tool?.toolInput === "string" && tool.toolInput ? tool.toolInput : null,
    text: text ? preview(text, 400) : null,
    isHeartbeat: Boolean(frame?.isHeartbeat),
    launchId: frame?.launchId || null,
    clientSeq: Number(frame?.clientSeq) || 0,
  };
}

function normalizeTimeline(frames) {
  const rows = [];
  for (const frame of frames || []) {
    const entry = normalizeFrame(frame);
    const previous = rows.at(-1);
    if (previous && previous.clientSeq === entry.clientSeq && previous.launchId === entry.launchId) continue;
    rows.push(entry);
  }
  return rows.sort((left, right) => left.at - right.at);
}

// Groups the raw frame stream into "action runs". A run is the same tool acting
// on the same target, repeated. Neutral envelope frames neither break nor extend
// a run, so a heartbeat can never inflate the repeat counter.
function actionRuns(timeline) {
  const runs = [];
  const lastTargetByTool = new Map();
  let current = null;
  for (const entry of timeline) {
    // A liveness heartbeat carries no new evidence. It must neither break an
    // action run nor inflate the repeat counter: being busy is not progress.
    if (entry.isHeartbeat && !entry.toolName) continue;
    let signature = null;
    if (entry.toolName) {
      if (entry.target) lastTargetByTool.set(entry.toolName, entry.target);
      const target = entry.target || lastTargetByTool.get(entry.toolName) || "";
      signature = `tool:${entry.toolName}|${target}`;
    } else if (!NEUTRAL_KINDS.has(entry.detailKind)) {
      signature = `kind:${entry.detailKind}|${entry.detail}`;
    }
    if (!signature) continue;
    if (!current || current.signature !== signature) {
      current = {
        signature,
        toolName: entry.toolName,
        target: entry.toolName ? (entry.target || lastTargetByTool.get(entry.toolName) || "") : null,
        detailKind: entry.detailKind,
        detail: entry.detail,
        firstAt: entry.at,
        lastAt: entry.at,
        frames: 0,
        actions: 0,
        isHeartbeat: entry.isHeartbeat,
      };
      runs.push(current);
    }
    current.frames += 1;
    current.lastAt = entry.at;
    current.detail = entry.detail || current.detail;
    current.detailKind = entry.detailKind || current.detailKind;
    current.isHeartbeat = entry.isHeartbeat;
    if (entry.entryKind === "tool_start" || START_KINDS.has(entry.detailKind)) current.actions += 1;
  }
  for (const run of runs) {
    run.repeatCount = run.actions || run.frames;
  }
  return runs;
}

// The raw daemon stream is mostly transport envelope: thinking_started,
// thinking_end, model_response_started, tool_end, lifecycle markers and bare
// liveness heartbeats. None of them is an action. Partial model reasoning text
// is not an action either — it is the agent thinking out loud, and listing every
// chunk of it is what turned a single direct question into sixty timeline rows.
// Only evidence rows are shown; the envelope is counted and reported as a summary.
function isEvidenceRow(entry) {
  if (entry.toolName) return true;
  if (entry.isHeartbeat) return false;
  return !NEUTRAL_KINDS.has(entry.detailKind);
}

function timelineStats(timeline, collapsedRows) {
  let actionFrames = 0;
  let heartbeatFrames = 0;
  let envelopeFrames = 0;
  let lastActionAt = null;
  for (const entry of timeline) {
    if (isEvidenceRow(entry)) {
      actionFrames += 1;
      lastActionAt = entry.at;
    } else if (entry.isHeartbeat) heartbeatFrames += 1;
    else envelopeFrames += 1;
  }
  return {
    frames: timeline.length,
    actionFrames,
    heartbeatFrames,
    envelopeFrames,
    collapsedRows,
    lastActionAt: iso(lastActionAt),
  };
}

function collapseTimeline(timeline, limit = 30) {
  const rows = [];
  for (const entry of timeline) {
    if (!isEvidenceRow(entry)) continue;
    const signature = entry.toolName
      ? `tool:${entry.toolName}|${entry.target || ""}|${entry.detailKind}`
      : `kind:${entry.detailKind}|${entry.detail}`;
    const previous = rows.at(-1);
    if (previous && previous.signature === signature) {
      previous.count += 1;
      previous.lastAt = entry.at;
      previous.isHeartbeat = previous.isHeartbeat && entry.isHeartbeat;
      continue;
    }
    rows.push({
      signature,
      at: entry.at,
      lastAt: entry.at,
      count: 1,
      detailKind: entry.detailKind,
      detail: entry.detail,
      toolName: entry.toolName,
      target: entry.target,
      text: entry.text,
      isHeartbeat: entry.isHeartbeat,
    });
  }
  return rows.slice(-limit).reverse().map((row) => ({
    at: iso(row.at),
    lastAt: iso(row.lastAt),
    count: row.count,
    detailKind: row.detailKind || null,
    detail: row.detail || null,
    toolName: row.toolName || null,
    target: row.target || null,
    text: row.text || null,
    isHeartbeat: row.isHeartbeat,
  }));
}

function mentionedFor(message, agentId) {
  // DM 私信即点名：收件人只有该 agent，没有 @ 也等同 @我，
  // 否则「待处理 @我」会对私信积压显示 0，与未消费总数自相矛盾。
  if (message.channel_kind === "dm") return true;
  const ids = mentionIdsFromMessage(message);
  if (Array.isArray(ids) && ids.includes(agentId)) return true;
  return /@all\b/i.test(String(message.content || ""));
}

function severityFor(ageMs, threshold) {
  return ageMs >= threshold * 3 ? "critical" : "warning";
}

export function createActivityBoard({
  db,
  hub,
  thresholds = {},
  refreshMs = 5_000,
  debounceMs = 250,
} = {}) {
  const limits = { ...ACTIVITY_THRESHOLDS, ...thresholds };
  const events = new EventEmitter();
  events.setMaxListeners(0);
  let closed = false;
  let lastBoardKey = "";
  let lastBoardAt = 0;
  let lastAttentionKey = "";
  let lastPayload = null;
  let debounceTimer = null;

  const backlogStatement = () => db.prepare(
    `SELECT d.id AS delivery_id, d.seq AS delivery_seq, d.state AS delivery_state,
            m.id AS message_id, m.seq AS message_seq, m.content, m.created_at, m.mentions_json,
            m.await_human,
            m.sender_id, s.name AS sender_name, s.display_name AS sender_display_name,
            c.id AS channel_id, c.name AS channel_name, c.kind AS channel_kind,
            c.short_id, c.parent_channel_id, p.name AS parent_name
     FROM delivery d
     JOIN message m ON m.id = d.message_id
     JOIN channel c ON c.id = m.channel_id
     LEFT JOIN channel p ON p.id = c.parent_channel_id
     LEFT JOIN member s ON s.id = m.sender_id
     WHERE d.agent_id = ? AND d.inbox_state = 'pending' AND d.state <> 'failed'
     ORDER BY m.created_at ASC, d.seq ASC`,
  );

  function attentionRows() {
    const map = new Map();
    for (const row of db.prepare("SELECT * FROM agent_attention").all()) {
      if (!map.has(row.agent_id)) map.set(row.agent_id, new Map());
      map.get(row.agent_id).set(row.signal_key, row);
    }
    return map;
  }

  function backlogFor(agentId, nowMs) {
    const rows = backlogStatement().all(agentId);
    const items = rows.map((row) => {
      const createdAt = ms(row.created_at) ?? nowMs;
      // A message addressed to a human makes every agent delivery of it a
      // courtesy cc: the human's silence is not an agent obligation, so these
      // items never count as owed receipts nor drive attention signals. They
      // stay visible in the inbox list, labelled as human-directed.
      const mention = parseMentions(
        row.content,
        listChannelMembers(db, row.channel_id),
        mentionIdsFromMessage(row),
      );
      return {
        deliveryId: row.delivery_id,
        deliverySeq: Number(row.delivery_seq),
        messageId: row.message_id,
        messageSeq: Number(row.message_seq),
        channelId: row.channel_id,
        channelKind: row.channel_kind,
        channelLabel: channelLabel(row),
        parentChannelId: row.parent_channel_id || null,
        senderId: row.sender_id,
        senderName: row.sender_display_name || row.sender_name || null,
        createdAt: row.created_at,
        ageMs: Math.max(0, nowMs - createdAt),
        mentioned: mentionedFor(row, agentId),
        humanDirected: mention.humanIds.length > 0,
        awaitHuman: Boolean(row.await_human),
        preview: preview(row.content),
      };
    });
    const byChannel = new Map();
    for (const item of items) {
      const bucket = byChannel.get(item.channelId) || {
        channelId: item.channelId,
        channelLabel: item.channelLabel,
        channelKind: item.channelKind,
        parentChannelId: item.parentChannelId,
        total: 0,
        mentioned: 0,
        oldestAgeMs: 0,
      };
      bucket.total += 1;
      if (item.mentioned) bucket.mentioned += 1;
      bucket.oldestAgeMs = Math.max(bucket.oldestAgeMs, item.ageMs);
      byChannel.set(item.channelId, bucket);
    }
    // Owed = agent obligation only. Human-directed cc's are excluded from every
    // age/mention metric the signals consume, so a report waiting on a human
    // can never read as an ignored @mention or an unwoken runtime.
    const owedItems = items.filter((item) => !item.humanDirected);
    const mentionedItems = owedItems.filter((item) => item.mentioned);
    return {
      total: items.length,
      owed: owedItems.length,
      humanDirected: items.length - owedItems.length,
      mentioned: mentionedItems.length,
      oldestAgeMs: owedItems[0]?.ageMs ?? 0,
      oldestAt: owedItems[0]?.createdAt ?? null,
      oldestMessageId: owedItems[0]?.messageId ?? null,
      oldestMentionedAgeMs: mentionedItems[0]?.ageMs ?? 0,
      oldestMentionedAt: mentionedItems[0]?.createdAt ?? null,
      oldestMentionedMessageId: mentionedItems[0]?.messageId ?? null,
      byChannel: [...byChannel.values()].sort((left, right) => right.oldestAgeMs - left.oldestAgeMs),
      items: items.slice(0, 20),
    };
  }

  const heldStatement = () => db.prepare(
    `SELECT rd.id AS decision_id, rd.message_id, rd.channel_id, rd.held_reason,
            rd.final_agent_ids_json, rd.created_at AS held_at,
            m.seq AS message_seq, m.content, m.created_at,
            m.sender_id, s.name AS sender_name, s.display_name AS sender_display_name,
            c.name AS channel_name, c.kind AS channel_kind, c.short_id, p.name AS parent_name
     FROM route_decision rd
     JOIN message m ON m.id = rd.message_id
     JOIN channel c ON c.id = rd.channel_id
     LEFT JOIN channel p ON p.id = c.parent_channel_id
     LEFT JOIN member s ON s.id = m.sender_id
     WHERE rd.state = 'held'
     ORDER BY m.created_at ASC, m.seq ASC`,
  );

  function heldView(row) {
    return {
      decisionId: row.decision_id,
      messageId: row.message_id,
      messageSeq: Number(row.message_seq),
      channelId: row.channel_id,
      channelLabel: channelLabel(row),
      heldReason: row.held_reason || null,
      heldAt: row.held_at,
      senderId: row.sender_id,
      senderName: row.sender_display_name || row.sender_name || null,
      createdAt: row.created_at,
      finalAgentIds: JSON.parse(row.final_agent_ids_json || "[]"),
      preview: preview(row.content),
    };
  }

  // Held decisions whose frozen recipients include this agent: the agent is
  // parked waiting for a human decision, a neutral state — not an anomaly.
  function waitingHumanFor(agentId) {
    const items = heldStatement().all()
      .map(heldView)
      .filter((item) => item.finalAgentIds.includes(agentId));
    return {
      count: items.length,
      oldestAt: items[0]?.createdAt ?? null,
      items: items.slice(0, 20),
    };
  }

  function outputFor(agentId, startedAt, nowMs) {
    const last = db.prepare(
      "SELECT id,channel_id,created_at FROM message WHERE sender_id=? ORDER BY created_at DESC LIMIT 1",
    ).get(agentId);
    const lastOutputAt = last?.created_at || null;
    const baseline = lastOutputAt || startedAt || null;
    const baselineMs = ms(baseline);
    const sessionCount = startedAt
      ? Number(db.prepare(
        "SELECT COUNT(*) AS count FROM message WHERE sender_id=? AND created_at>=?",
      ).get(agentId, startedAt).count)
      : null;
    return {
      lastMessageAt: lastOutputAt,
      lastMessageId: last?.id || null,
      lastMessageChannelId: last?.channel_id || null,
      silenceMs: baselineMs == null ? null : Math.max(0, nowMs - baselineMs),
      silenceSince: baseline,
      sessionMessageCount: sessionCount,
    };
  }

  function signalsFor(facts, nowMs) {
    const signals = [];
    const { output, backlog, currentAction, run, activity, startedAt } = facts;
    const running = facts.running;
    // An agent only owes a receipt when something was actually delivered to it
    // and has not been consumed. Human-directed cc's never count. An agent
    // with an empty owed inbox and no running action is idle, not "silent":
    // alerting on it was a pure false positive.
    const owesReceipt = backlog.owed > 0;
    const lastOutputMs = ms(output.lastMessageAt);
    const observedAtMs = activity.at ?? ms(startedAt);
    const actedRecently = activity.at != null && nowMs - activity.at < limits.heartbeatGapMs;

    if (running && owesReceipt && output.silenceMs != null && output.silenceMs >= limits.silenceMs) {
      // Duration alone never escalates. Silence only becomes critical when an
      // explicit @mention has been ignored for three backlog windows as well.
      const ignoredMention = backlog.mentioned > 0
        && backlog.oldestMentionedAgeMs >= limits.backlogMs * 3;
      signals.push({
        kind: "silent",
        severity: output.silenceMs >= limits.silenceMs * 3 && ignoredMention ? "critical" : "warning",
        since: output.silenceSince,
        ageMs: output.silenceMs,
        signature: `silent:${Math.floor(output.silenceMs / limits.silenceMs)}`,
        metrics: {
          silenceMs: output.silenceMs,
          thresholdMs: limits.silenceMs,
          pending: backlog.total,
          mentioned: backlog.mentioned,
          oldestMentionedAgeMs: backlog.oldestMentionedAgeMs,
          active: actedRecently,
        },
      });
    }

    const staleMentioned = backlog.items.filter(
      (item) => item.mentioned && !item.humanDirected && item.ageMs >= limits.backlogMs,
    );
    if (running && staleMentioned.length > 0) {
      const oldest = staleMentioned[0];
      signals.push({
        kind: "backlog",
        severity: severityFor(oldest.ageMs, limits.backlogMs),
        since: oldest.createdAt,
        ageMs: oldest.ageMs,
        signature: `backlog:${oldest.messageId}`,
        metrics: {
          mentioned: staleMentioned.length,
          total: backlog.total,
          oldestAgeMs: oldest.ageMs,
          thresholdMs: limits.backlogMs,
          channels: [...new Set(staleMentioned.map((item) => item.channelLabel))],
        },
      });
    }

    if (running && run && currentAction?.toolName) {
      const spanMs = run.lastAt - run.firstAt;
      const producedOutput = ms(output.lastMessageAt) != null && ms(output.lastMessageAt) >= run.firstAt;
      if (run.repeatCount >= limits.spinCount && spanMs >= limits.spinWindowMs && !producedOutput) {
        signals.push({
          kind: "spinning",
          severity: run.repeatCount >= limits.spinCount * 2 ? "critical" : "warning",
          since: iso(run.firstAt),
          ageMs: Math.max(0, nowMs - run.firstAt),
          signature: `spin:${run.signature}:${Math.floor(run.repeatCount / limits.spinCount)}`,
          metrics: {
            toolName: currentAction.toolName,
            target: currentAction.target,
            repeatCount: run.repeatCount,
            spanMs,
            thresholdCount: limits.spinCount,
          },
        });
      }
    }

    const stallKind = activity.detailKind;
    if (STALL_KINDS.has(stallKind) || RUNTIME_ERROR_KINDS.has(stallKind)) {
      const modelError = classifyModelError(activity.detail);
      signals.push({
        kind: "stalled",
        severity: STALL_KINDS.has(stallKind) ? "critical" : "warning",
        since: iso(activity.at),
        ageMs: Math.max(0, nowMs - activity.at),
        signature: `stall:${stallKind}:${activity.launchId || ""}`,
        metrics: {
          detailKind: stallKind,
          detail: activity.detail,
          launchId: activity.launchId,
          // 模型 API 报错时给出可读类别，供监督器与前端展示提示。
          ...(modelError.category !== "model_unknown" ? { errorCategory: modelError.category } : {}),
        },
      });
    }

    // Work was delivered, and afterwards the agent neither acted nor spoke once.
    // That is not slowness: the delivery never woke the runtime up.
    const owedSinceMs = ms(backlog.oldestAt);
    if (running && owesReceipt && owedSinceMs != null && nowMs - owedSinceMs >= limits.wakeMs) {
      const actedSince = activity.at != null && activity.at >= owedSinceMs;
      const spokeSince = lastOutputMs != null && lastOutputMs >= owedSinceMs;
      if (!actedSince && !spokeSince) {
        const waitedMs = nowMs - owedSinceMs;
        signals.push({
          kind: "unwoken",
          severity: waitedMs >= limits.wakeMs * 3 ? "critical" : "warning",
          since: backlog.oldestAt,
          ageMs: waitedMs,
          signature: `unwoken:${backlog.oldestMessageId}`,
          metrics: {
            pending: backlog.total,
            mentioned: backlog.mentioned,
            waitedMs,
            thresholdMs: limits.wakeMs,
            oldestAt: backlog.oldestAt,
            lastActivityAt: iso(activity.at),
            lastMessageAt: output.lastMessageAt,
            channels: backlog.byChannel.map((bucket) => bucket.channelLabel),
          },
        });
      }
    }

    // A running session that owes work (or is mid-action) must keep producing
    // frames. Zero frames ever received is the strongest form of this gap, so
    // the session start is the baseline instead of short-circuiting the check.
    if (running && (owesReceipt || currentAction) && observedAtMs != null
      && nowMs - observedAtMs >= limits.heartbeatGapMs) {
      const gapMs = nowMs - observedAtMs;
      signals.push({
        kind: "unobserved",
        severity: severityFor(gapMs, limits.heartbeatGapMs),
        since: iso(observedAtMs),
        ageMs: gapMs,
        signature: `gap:${Math.floor(gapMs / limits.heartbeatGapMs)}`,
        metrics: {
          gapMs,
          thresholdMs: limits.heartbeatGapMs,
          startedAt,
          frames: facts.timeline.length,
          neverObserved: activity.at == null,
        },
      });
    }

    return signals;
  }

  function decorateSignals(agentId, signals, state, nowMs) {
    const agentState = state.get(agentId) || new Map();
    const muteRow = agentState.get("*");
    const mutedUntilMs = ms(muteRow?.muted_until);
    const muted = mutedUntilMs != null && mutedUntilMs > nowMs;
    return signals.map((signal) => {
      const row = agentState.get(signal.kind);
      const acked = Boolean(row?.acked_at) && row?.signature === signal.signature;
      const clearedAtMs = ms(row?.cleared_at);
      // Cooldown only applies to a signal that went away and came back with the
      // same evidence inside the window. A continuously burning signal stays
      // visible, and genuinely new evidence always breaks through.
      const cooling = !acked && clearedAtMs != null
        && nowMs - clearedAtMs < limits.cooldownMs
        && row?.signature === signal.signature;
      return {
        ...signal,
        key: signal.kind,
        agentId,
        acked,
        ackedAt: acked ? row.acked_at : null,
        notifiedAt: row?.notified_at || null,
        muted,
        cooling,
        suppressed: acked || muted || cooling,
      };
    });
  }

  function agentFacts(runtime, nowMs) {
    const member = getMemberById(db, runtime.id);
    if (!member || member.kind !== "agent") return null;
    const timeline = normalizeTimeline(runtime.activityLog);
    const runs = actionRuns(timeline);
    const run = runs.at(-1) || null;
    const startedAt = runtime.startedAt || null;
    const startedAtMs = ms(startedAt);
    const output = outputFor(member.id, startedAt, nowMs);
    const backlog = backlogFor(member.id, nowMs);
    const waitingHuman = waitingHumanFor(member.id);
    const last = timeline.at(-1) || null;
    const activity = {
      at: last?.at ?? ms(runtime.lastActivityAt) ?? null,
      detailKind: last?.detailKind || runtime.activity?.detailKind || null,
      detail: last?.detail || runtime.activity?.detail || null,
      isHeartbeat: last?.isHeartbeat ?? Boolean(runtime.activity?.isHeartbeat),
      launchId: last?.launchId || runtime.activity?.launchId || null,
      gapMs: last?.at ? Math.max(0, nowMs - last.at) : null,
    };
    const lifecycleState = runtime.lifecycleState || (runtime.started ? "running" : "stopped");
    const running = Boolean(runtime.started) || lifecycleState === "running" || lifecycleState === "starting";
    const stats = timelineStats(timeline, 0);
    const lastActionMs = ms(stats.lastActionAt);
    // Three honest states, never two: a session is working only while concrete
    // evidence is fresh; it is holding when the only fresh frames are control
    // plane holds; otherwise it is idle (or awaiting a receipt). An old action
    // from a finished turn must never be presented as "what it is doing now".
    const working = running && lastActionMs != null && nowMs - lastActionMs < limits.actionFreshMs;
    const holding = running && !working && activity.at != null
      && nowMs - activity.at < limits.actionFreshMs && HOLD_KINDS.has(activity.detailKind);
    const currentAction = working && run
      ? {
        toolName: run.toolName,
        target: run.target || null,
        label: run.detail || run.toolName || run.detailKind || null,
        detailKind: run.detailKind || null,
        since: iso(run.firstAt),
        lastAt: iso(run.lastAt),
        repeatCount: run.repeatCount,
        frameCount: run.frames,
        spanMs: run.lastAt - run.firstAt,
        isHeartbeat: run.isHeartbeat,
      }
      : null;
    const computer = getComputerById(db, member.computer_id);
    return {
      member,
      running,
      working,
      holding,
      waitingHuman,
      lifecycleState,
      startedAt,
      output,
      backlog,
      activity,
      currentAction,
      run,
      timeline,
      stats,
      session: {
        startedAt,
        elapsedMs: startedAtMs == null ? null : Math.max(0, nowMs - startedAtMs),
        sessionId: runtime.sessionId || null,
      },
      computerName: computer?.display_name || computer?.name || null,
      pending: Number(runtime.pending) || 0,
      sends: Number(runtime.sends) || 0,
      lastSeenSeq: Number(runtime.lastSeenSeq) || 0,
      lifecycleError: runtime.error || null,
      operationType: runtime.operationType || null,
    };
  }

  function buildAgentView(runtime, state, nowMs, { timelineLimit = 24 } = {}) {
    const facts = agentFacts(runtime, nowMs);
    if (!facts) return null;
    const signals = decorateSignals(
      facts.member.id,
      signalsFor(facts, nowMs),
      state,
      nowMs,
    );
    const muteRow = state.get(facts.member.id)?.get("*");
    const timeline = collapseTimeline(facts.timeline, timelineLimit);
    const owesReceipt = facts.backlog.owed > 0;
    return {
      id: facts.member.id,
      name: facts.member.name,
      displayName: facts.member.display_name || facts.member.name,
      avatarUrl: facts.member.avatar_url || null,
      runtime: facts.member.runtime,
      model: facts.member.model,
      computerId: facts.member.computer_id || null,
      computerName: facts.computerName,
      // 看板行透出归属：前端据此对同群共享的他人 Agent 只读展示。
      creatorId: facts.member.creator_id || null,
      status: facts.member.status,
      lifecycleState: facts.lifecycleState,
      lifecycleError: facts.lifecycleError,
      operationType: facts.operationType,
      running: facts.running,
      // Working means fresh concrete evidence; holding means a control-plane
      // retry loop; idle means nothing delivered and nothing in flight. Neither
      // an attention signal nor a live process implies work.
      working: facts.working,
      holding: facts.holding,
      // Waiting on a human decision is a neutral parked state, not an anomaly:
      // it shows as a grey chip and keeps the agent out of the idle bucket.
      waitingHuman: facts.waitingHuman,
      idle: facts.running && !owesReceipt && !facts.working && !facts.holding
        && facts.waitingHuman.count === 0,
      owesReceipt,
      session: facts.session,
      currentAction: facts.currentAction,
      output: facts.output,
      backlog: facts.backlog,
      activity: {
        lastAt: iso(facts.activity.at),
        gapMs: facts.activity.gapMs,
        detailKind: facts.activity.detailKind,
        detail: facts.activity.detail,
        isHeartbeat: facts.activity.isHeartbeat,
        frames: facts.timeline.length,
      },
      pending: facts.pending,
      sends: facts.sends,
      lastSeenSeq: facts.lastSeenSeq,
      timeline,
      timelineStats: { ...facts.stats, collapsedRows: timeline.length },
      signals,
      attention: signals.filter((signal) => !signal.suppressed),
      mutedUntil: muteRow?.muted_until && ms(muteRow.muted_until) > nowMs ? muteRow.muted_until : null,
    };
  }

  function compute({ timelineLimit = 24 } = {}) {
    const nowMs = Date.now();
    const state = attentionRows();
    const snapshot = hub.snapshot();
    const agents = snapshot.agents
      .map((runtime) => buildAgentView(runtime, state, nowMs, { timelineLimit }))
      .filter(Boolean)
      .filter((agent) => agent.running);
    agents.sort((left, right) => {
      const rank = (agent) => (agent.attention.some((signal) => signal.severity === "critical") ? 0
        : agent.attention.length ? 1 : 2);
      return rank(left) - rank(right) || left.displayName.localeCompare(right.displayName);
    });
    const attention = agents.flatMap((agent) => agent.attention.map((signal) => ({
      agentId: agent.id,
      agentName: agent.name,
      displayName: agent.displayName,
      key: signal.key,
      kind: signal.kind,
      severity: signal.severity,
      since: signal.since,
      ageMs: signal.ageMs,
      signature: signal.signature,
      metrics: signal.metrics,
    })));
    attention.sort((left, right) => (left.severity === right.severity
      ? right.ageMs - left.ageMs
      : left.severity === "critical" ? -1 : 1));
    // The pause ledger: open gates and every held decision, so the drawer can
    // show exactly what is waiting on a human and offer the override.
    const held = heldStatement().all().map(heldView);
    const gates = db.prepare("SELECT * FROM conversation_gate ORDER BY created_at").all().map((gate) => {
      const channel = db.prepare(
        `SELECT c.name AS channel_name, c.kind AS channel_kind, c.short_id, p.name AS parent_name
         FROM channel c LEFT JOIN channel p ON p.id = c.parent_channel_id WHERE c.id=?`,
      ).get(gate.channel_id);
      return {
        channelId: gate.channel_id,
        channelLabel: channel ? channelLabel(channel) : gate.channel_id,
        gateMessageId: gate.gate_message_id,
        createdAt: gate.created_at,
        heldCount: held.filter((item) => item.channelId === gate.channel_id).length,
      };
    });
    return {
      generatedAt: iso(nowMs),
      thresholds: limits,
      agents,
      attention,
      waitingHuman: { gates, heldCount: held.length, held },
      counts: {
        running: agents.length,
        working: agents.filter((agent) => agent.working).length,
        // Every visible chip must be accountable in the lead counts: holding
        // already excludes working, and awaitingReceipt excludes both, so the
        // buckets partition the strip instead of double-counting one session.
        holding: agents.filter((agent) => agent.holding).length,
        awaitingReceipt: agents.filter((agent) => agent.owesReceipt && !agent.working && !agent.holding).length,
        attention: attention.length,
        agentsWithAttention: new Set(attention.map((item) => item.agentId)).size,
        critical: attention.filter((item) => item.severity === "critical").length,
        waitingHuman: held.length,
      },
    };
  }

  // Ages are recomputed by the client from `since`, so the wire payload only
  // needs to change when the underlying evidence changes. This keeps a room of
  // eleven agents from turning into a five-second repaint storm.
  function structuralKey(payload) {
    return JSON.stringify([payload.agents.map((agent) => [
      agent.id,
      agent.lifecycleState,
      agent.session.startedAt,
      agent.session.sessionId,
      agent.currentAction?.toolName,
      agent.currentAction?.target,
      agent.currentAction?.repeatCount,
      agent.currentAction?.since,
      agent.output.lastMessageAt,
      agent.backlog.total,
      agent.backlog.owed,
      agent.backlog.mentioned,
      agent.backlog.oldestMentionedMessageId,
      agent.activity.lastAt,
      agent.activity.detailKind,
      agent.idle,
      agent.working,
      agent.holding,
      agent.waitingHuman.count,
      agent.waitingHuman.oldestAt,
      agent.mutedUntil,
      agent.timeline[0]?.at,
      agent.timeline[0]?.count,
      agent.timelineStats.frames,
      agent.signals.map((signal) => [signal.kind, signal.signature, signal.acked, signal.suppressed]),
    ]), payload.waitingHuman.held.map((item) => [item.decisionId, item.messageId, item.heldReason])]);
  }

  function attentionKey(payload) {
    return JSON.stringify(payload.attention.map((item) => [item.agentId, item.kind, item.signature]));
  }

  function markNotified(payload) {
    const timestamp = now();
    const statement = db.prepare(
      `INSERT INTO agent_attention (agent_id,signal_key,signature,notified_at,cleared_at,updated_at)
       VALUES (?,?,?,?,NULL,?)
       ON CONFLICT(agent_id,signal_key) DO UPDATE SET signature=excluded.signature,
         notified_at=excluded.notified_at, cleared_at=NULL, updated_at=excluded.updated_at`,
    );
    for (const item of payload.attention) {
      statement.run(item.agentId, item.kind, item.signature, timestamp, timestamp);
    }
  }

  // Records the moment a signal kind stops burning so a flapping condition has
  // to survive the cooldown before it is allowed to alert again.
  function trackClears(payload) {
    const timestamp = now();
    const rows = db.prepare("SELECT * FROM agent_attention WHERE signal_key<>'*'").all();
    const byAgent = new Map();
    for (const agent of payload.agents) {
      byAgent.set(agent.id, new Set(agent.signals.map((signal) => signal.kind)));
    }
    const clear = db.prepare(
      "UPDATE agent_attention SET cleared_at=?,updated_at=? WHERE agent_id=? AND signal_key=? AND cleared_at IS NULL",
    );
    const revive = db.prepare(
      "UPDATE agent_attention SET cleared_at=NULL,updated_at=? WHERE agent_id=? AND signal_key=? AND cleared_at IS NOT NULL",
    );
    for (const row of rows) {
      const active = byAgent.get(row.agent_id);
      if (!active) continue;
      if (active.has(row.signal_key)) revive.run(timestamp, row.agent_id, row.signal_key);
      else clear.run(timestamp, timestamp, row.agent_id, row.signal_key);
    }
  }

  function refresh({ force = false } = {}) {
    if (closed) return null;
    const payload = compute();
    lastPayload = payload;
    const key = structuralKey(payload);
    const nowMs = Date.now();
    if (force || key !== lastBoardKey || nowMs - lastBoardAt >= 30_000) {
      lastBoardKey = key;
      lastBoardAt = nowMs;
      events.emit("agent.board", payload);
    }
    const nextAttentionKey = attentionKey(payload);
    if (nextAttentionKey !== lastAttentionKey) {
      lastAttentionKey = nextAttentionKey;
      markNotified(payload);
      events.emit("agent.attention", {
        generatedAt: payload.generatedAt,
        attention: payload.attention,
        counts: payload.counts,
      });
    }
    trackClears(payload);
    return payload;
  }

  function schedule() {
    if (closed || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      try {
        refresh();
      } catch (error) {
        console.error("activity board refresh failed", error);
      }
    }, debounceMs);
    debounceTimer.unref?.();
  }

  const subscriptions = [
    "agent.activity",
    "agent.status",
    "agent.session",
    "message.created",
    "delivery",
    "delivery.ack",
    "machine.status",
  ];
  for (const type of subscriptions) hub.events.on(type, schedule);

  const interval = setInterval(() => {
    try {
      refresh();
    } catch (error) {
      console.error("activity board refresh failed", error);
    }
  }, refreshMs);
  interval.unref?.();

  function writeState(agentId, signalKey, values) {
    const timestamp = now();
    const existing = db.prepare(
      "SELECT * FROM agent_attention WHERE agent_id=? AND signal_key=?",
    ).get(agentId, signalKey);
    const next = {
      signature: values.signature ?? existing?.signature ?? null,
      acked_at: values.acked_at !== undefined ? values.acked_at : existing?.acked_at ?? null,
      notified_at: values.notified_at !== undefined ? values.notified_at : existing?.notified_at ?? null,
      cleared_at: values.cleared_at !== undefined ? values.cleared_at : existing?.cleared_at ?? null,
      muted_until: values.muted_until !== undefined ? values.muted_until : existing?.muted_until ?? null,
    };
    db.prepare(
      `INSERT INTO agent_attention
         (agent_id,signal_key,signature,acked_at,notified_at,cleared_at,muted_until,updated_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(agent_id,signal_key) DO UPDATE SET signature=excluded.signature,
         acked_at=excluded.acked_at, notified_at=excluded.notified_at, cleared_at=excluded.cleared_at,
         muted_until=excluded.muted_until, updated_at=excluded.updated_at`,
    ).run(
      agentId, signalKey, next.signature, next.acked_at, next.notified_at,
      next.cleared_at, next.muted_until, timestamp,
    );
    return next;
  }

  function requireAgent(agentId) {
    const member = getMemberById(db, agentId);
    if (!member || member.kind !== "agent") {
      const error = new Error("agent does not exist");
      error.statusCode = 404;
      error.code = "agent_not_found";
      throw error;
    }
    return member;
  }

  refresh({ force: true });

  return {
    events,
    thresholds: limits,
    snapshot() {
      return refresh({ force: true }) || lastPayload || compute();
    },
    agentSnapshot(agentId, { timelineLimit = 60 } = {}) {
      requireAgent(agentId);
      const runtime = hub.snapshot().agents.find((agent) => agent.id === agentId);
      if (!runtime) return null;
      return buildAgentView(runtime, attentionRows(), Date.now(), { timelineLimit });
    },
    ack(agentId, signalKey) {
      requireAgent(agentId);
      if (!SIGNAL_KINDS.includes(signalKey)) {
        const error = new Error("unknown signal kind");
        error.statusCode = 400;
        error.code = "invalid_signal_key";
        throw error;
      }
      const payload = compute();
      const agent = payload.agents.find((item) => item.id === agentId);
      const signal = agent?.signals.find((item) => item.kind === signalKey);
      writeState(agentId, signalKey, {
        signature: signal?.signature ?? null,
        acked_at: now(),
        cleared_at: null,
      });
      return this.snapshot();
    },
    mute(agentId, minutes) {
      requireAgent(agentId);
      const value = Number(minutes);
      if (!Number.isFinite(value) || value < 0 || value > 24 * 60) {
        const error = new Error("minutes must be between 0 and 1440");
        error.statusCode = 400;
        error.code = "invalid_mute_minutes";
        throw error;
      }
      writeState(agentId, "*", {
        muted_until: value === 0 ? null : iso(Date.now() + value * 60 * 1000),
      });
      return this.snapshot();
    },
    attentionState(agentId) {
      const rows = db.prepare("SELECT * FROM agent_attention WHERE agent_id=?").all(agentId);
      const mute = rows.find((row) => row.signal_key === "*");
      return {
        mutedUntil: mute?.muted_until && ms(mute.muted_until) > Date.now() ? mute.muted_until : null,
        acked: rows.filter((row) => row.signal_key !== "*" && row.acked_at).map((row) => ({
          key: row.signal_key,
          signature: row.signature,
          ackedAt: row.acked_at,
        })),
      };
    },
    refresh,
    close() {
      closed = true;
      clearInterval(interval);
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = null;
      for (const type of subscriptions) hub.events.off(type, schedule);
      events.removeAllListeners();
    },
  };
}