// Reminder 触发引擎：进程内单例定时器，到期扫描 + fire 事务 + 双路产物。
// 设计依据：DOC/定时任务Reminder服务端补齐设计.md §7。
//
// 系统回执 sender：专用 system member 行（固定 id，软删除）。
// - MESSAGE_SELECT 强制 JOIN member（无 deleted_at 过滤）→ 必须有 member 行；
// - listMembers/getMemberById/callerAgent 均过滤 deleted_at → 不污染名册/鉴权；
// - mention 唯一索引仅覆盖 deleted_at IS NULL → 无冲突。
// 投递绕过 fanout 直接 hub.deliver 只投作者：routed fanout 对无 mention 的
// 非 human 消息会 skipped，且 fire 不应触发 ownership/gate/hop 副作用。
import { getChannelById } from "./channels.js";
import { config } from "./config.js";
import { now, withTransaction } from "./db.js";
import { appendMessage, getMessageById } from "./messages.js";
import { computeNextFireAt, nextWallClockFire, parseRepeatRule, recordReminderEvent } from "./reminders.js";

export const SYSTEM_SENDER_ID = "00000000-0000-4000-8000-000000000000";
export const OVERDUE_GRACE_MS = 60_000;

export function ensureSystemMember(db) {
  if (db.prepare("SELECT id FROM member WHERE id=?").get(SYSTEM_SENDER_ID)) return;
  const timestamp = now();
  db.prepare(
    `INSERT INTO member
      (id,server_id,kind,name,display_name,mention_key,role,status,creator_id,created_at,deleted_at)
     VALUES (?,?, 'agent', 'system', 'system', 'system', 'member', 'inactive', NULL, ?, ?)
     ON CONFLICT DO NOTHING`,
  ).run(SYSTEM_SENDER_ID, config.serverId, timestamp, timestamp);
  if (!db.prepare("SELECT id FROM member WHERE id=?").get(SYSTEM_SENDER_ID)) {
    throw new Error("system sender member could not be created");
  }
}

function activeChannelMember(db, channelId, memberId) {
  return Boolean(db.prepare(
    "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
  ).get(channelId, memberId));
}

// 周期任务停机期间错过的次数（合并补发只 fire 一次，metadata 记 missed_count）。
function missedOccurrences(parsed, tz, scheduledMs, nowMs) {
  if (parsed.kind === "interval") {
    // 严格介于 scheduled 与 now 之间的错过次数；now 恰在匹配点上时
    // 该点即本次合并补发，不计入 missed。
    return Math.max(0, Math.ceil((nowMs - scheduledMs) / (parsed.intervalSeconds * 1_000)) - 1);
  }
  let missed = 0;
  let cursor = scheduledMs;
  while (missed < 1_000) {
    const next = nextWallClockFire(parsed, tz, cursor);
    if (next >= nowMs) break;
    missed += 1;
    cursor = next;
  }
  return missed;
}

// 单个 reminder 的 fire 事务：复核 → 计数/状态滚算 → 事件 → 锚点回执 →
// COMMIT → 事务外投递（失败不回滚状态，delivery 持久化兜底）。
export function fireReminder(db, hub, reminderId, { nowMs = Date.now() } = {}) {
  const isoNow = new Date(nowMs).toISOString();
  const fired = withTransaction(db, () => {
    const row = db.prepare("SELECT * FROM reminder WHERE id=?").get(reminderId);
    if (!row || row.status !== "scheduled" || row.fire_at > isoNow) return null;
    const scheduledMs = Date.parse(row.fire_at);
    const overdue = nowMs - scheduledMs > OVERDUE_GRACE_MS;
    const parsed = row.repeat_rule ? parseRepeatRule(row.repeat_rule) : null;
    const fireCount = Number(row.fire_count) + 1;
    let status = "fired";
    let nextFireAt = null;
    let missedCount = 0;
    if (parsed) {
      status = "scheduled";
      nextFireAt = new Date(computeNextFireAt(parsed, row.tz, nowMs)).toISOString();
      missedCount = missedOccurrences(parsed, row.tz, scheduledMs, nowMs);
    }
    db.prepare(
      "UPDATE reminder SET status=?,fire_at=?,fired_at=?,fire_count=?,updated_at=? WHERE id=?",
    ).run(status, nextFireAt || row.fire_at, isoNow, fireCount, isoNow, row.id);

    // 锚点回执：锚点消息/频道可用且作者仍在频道内才投递；否则降级仅
    // inbox app 项（metadata 标 anchor_unavailable），周期任务继续滚算。
    const anchor = row.msg_id ? getMessageById(db, row.msg_id) : null;
    const channel = row.channel_id ? getChannelById(db, row.channel_id) : null;
    const author = db.prepare(
      "SELECT * FROM member WHERE id=? AND kind='agent' AND deleted_at IS NULL",
    ).get(row.owner_agent_id) || null;
    let receipt = null;
    const anchorUnavailable = !(anchor && channel && !channel.archived_at && author
      && activeChannelMember(db, channel.id, author.id));
    if (!anchorUnavailable) {
      ensureSystemMember(db);
      const parts = [`⏰ Reminder fired: "${row.title}"`];
      if (overdue) parts.push("(OVERDUE)");
      if (parsed) {
        parts.push(`(recurring · ${row.repeat_rule}, next=${nextFireAt})`);
        if (missedCount > 0) parts.push(`[missed ${missedCount} run(s), merged]`);
      }
      if (row.payload_json != null) parts.push(`payload=${row.payload_json}`);
      receipt = appendMessage(db, {
        channelId: channel.id,
        senderId: SYSTEM_SENDER_ID,
        senderType: "system",
        content: parts.join(" "),
        threadId: channel.kind === "thread" ? channel.id : null,
        rootMessageId: channel.kind === "thread" ? channel.root_message_id : null,
        mentionIds: [author.id],
      }).message;
    }
    recordReminderEvent(db, {
      reminderId: row.id,
      eventType: "fired",
      actorType: "system",
      nextFireAt,
      metadata: {
        fire_count: fireCount,
        overdue,
        missed_count: missedCount,
        ...(anchorUnavailable ? { anchor_unavailable: true } : {}),
        ...(receipt ? { receipt_message_id: receipt.id } : {}),
      },
      occurredAt: isoNow,
    });
    return { row, receipt, author, fireCount, status, nextFireAt, overdue, missedCount, anchorUnavailable };
  });
  if (!fired) return null;
  if (fired.receipt && fired.author) {
    // 事务外投递：只唤醒作者，频道内其他人可见回执但不被唤醒。
    try {
      hub.noteMessage(fired.receipt);
      hub.deliver(fired.receipt, [fired.author], {
        mention: { all: false, names: [], ids: [fired.author.id], unknown: [] },
        routeReason: "direct",
        routeDetail: "reminder_fire",
      });
    } catch (error) {
      console.error(`reminder fire delivery failed (${reminderId})`, error);
    }
  }
  return {
    reminderId,
    fireCount: fired.fireCount,
    status: fired.status,
    nextFireAt: fired.nextFireAt,
    overdue: fired.overdue,
    missedCount: fired.missedCount,
    anchorUnavailable: fired.anchorUnavailable,
    receiptMessageId: fired.receipt?.id || null,
  };
}

export function createReminderScheduler({
  db, hub, intervalMs = 5_000, batchSize = 50, nowFn = () => Date.now(),
}) {
  let timer = null;
  function tick() {
    const isoNow = new Date(nowFn()).toISOString();
    const due = db.prepare(
      "SELECT id FROM reminder WHERE status='scheduled' AND fire_at<=? ORDER BY fire_at LIMIT ?",
    ).all(isoNow, batchSize);
    for (const row of due) {
      try {
        fireReminder(db, hub, row.id, { nowMs: nowFn() });
      } catch (error) {
        console.error(`reminder fire failed (${row.id})`, error);
      }
    }
    return due.length;
  }
  return {
    tick,
    start() {
      if (timer) return;
      ensureSystemMember(db);
      // 启动立即跑一轮：覆盖停机期间错过的任务（misfire 补发）。
      tick();
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}