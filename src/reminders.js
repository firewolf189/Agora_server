// 定时任务 Reminder 领域层：recurrence 解析、CRUD、事件投影、inbox app 项。
// 设计依据：DOC/定时任务Reminder服务端补齐设计.md（一期）。
// 契约依据：agora-computer-src/packages/shared/src/agentApiContract.ts
//   agentApiReminderSummarySchema / agentApiReminderEventSummarySchema
//   daemonApiContract.ts daemonApiInboxAppItemSchema / AcknowledgedAppSource。
import { assertChannelMember, resolveTarget } from "./channels.js";
import { now, withTransaction } from "./db.js";
import { formatTarget, uuid } from "./ids.js";
import { getMessageById } from "./messages.js";
import { getMemberById } from "./members.js";

export const ACTIVE_REMINDER_LIMIT = 100;
export const MIN_INTERVAL_SECONDS = 60;
export const MAX_INTERVAL_SECONDS = 365 * 86_400;

const REMINDER_STATUSES = new Set(["scheduled", "fired", "canceled"]);
const WEEKDAY_INDEX = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const UNIT_SECONDS = { s: 1, m: 60, h: 3_600, d: 86_400 };

export function reminderError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function fail(statusCode, code, message) {
  throw reminderError(statusCode, code, message);
}

// ---------------------------------------------------------------------------
// recurrence 解析与下一次触发时间
// ---------------------------------------------------------------------------

function parseTimeOfDay(hourRaw, minuteRaw) {
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23
    || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    fail(400, "invalid_repeat_rule", "repeat time of day must be HH:MM (00:00-23:59)");
  }
  return { hour, minute };
}

// 非法规则直接 400（一期决策：不静默降级 unsupported）。
export function parseRepeatRule(rule) {
  const raw = String(rule ?? "").trim();
  if (!raw) return null;
  let match = raw.match(/^every:(\d+)([smhd])$/i);
  if (match) {
    const seconds = Number(match[1]) * UNIT_SECONDS[match[2].toLowerCase()];
    if (!Number.isSafeInteger(seconds) || seconds < MIN_INTERVAL_SECONDS || seconds > MAX_INTERVAL_SECONDS) {
      fail(400, "invalid_repeat_rule",
        `every: interval must be between ${MIN_INTERVAL_SECONDS}s and 365d`);
    }
    return { kind: "interval", intervalSeconds: seconds, description: raw };
  }
  match = raw.match(/^daily@(\d{1,2}):(\d{2})$/i);
  if (match) {
    return { kind: "daily", ...parseTimeOfDay(match[1], match[2]), description: raw };
  }
  match = raw.match(/^weekly:([a-z,]+)@(\d{1,2}):(\d{2})$/i);
  if (match) {
    const names = match[1].toLowerCase().split(",").filter(Boolean);
    const days = [...new Set(names.map((name) => WEEKDAY_INDEX[name]))];
    if (!names.length || days.some((day) => day === undefined)) {
      fail(400, "invalid_repeat_rule", "weekly days must be sun,mon,tue,wed,thu,fri,sat");
    }
    days.sort((left, right) => left - right);
    return { kind: "weekly", days, ...parseTimeOfDay(match[2], match[3]), description: raw };
  }
  fail(400, "invalid_repeat_rule",
    `unsupported repeat rule: ${raw} (expected every:<N><s|m|h|d>, daily@HH:MM or weekly:<days>@HH:MM)`);
}

export function assertTimeZone(tz) {
  if (tz == null || tz === "") return;
  if (typeof tz !== "string") fail(400, "invalid_timezone", "tz must be an IANA time zone string");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    fail(400, "invalid_timezone", `unknown IANA time zone: ${tz}`);
  }
}

function zonedParts(ms, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
  });
  const parts = {};
  for (const part of formatter.formatToParts(new Date(ms))) parts[part.type] = part.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAY_INDEX[String(parts.weekday).toLowerCase()],
  };
}

// 墙钟 → UTC 毫秒。DST 折叠（歧义）取较早一次；DST 缺口（不存在的墙钟）
// 顺延到跳变后的下一个有效时刻（设计 §12.4）。
function wallClockMs(timeZone, year, month, day, hour, minute) {
  const target = Date.UTC(year, month - 1, day, hour, minute);
  const offsetAt = (ms) => {
    const parts = zonedParts(ms, timeZone);
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - ms;
  };
  const first = target - offsetAt(target);
  const second = target - offsetAt(first);
  const matches = (ms) => {
    const parts = zonedParts(ms, timeZone);
    return parts.year === year && parts.month === month && parts.day === day
      && parts.hour === hour && parts.minute === minute;
  };
  const valid = [first, second].filter(matches);
  if (valid.length) return Math.min(...valid);
  return Math.max(first, second);
}

// tz 墙钟下严格晚于 fromMs 的下一个 daily/weekly 匹配点。
export function nextWallClockFire(parsed, tz, fromMs) {
  const zone = tz || "UTC";
  const start = zonedParts(fromMs, zone);
  for (let dayOffset = 0; dayOffset <= 8; dayOffset += 1) {
    const calendar = new Date(Date.UTC(start.year, start.month - 1, start.day) + dayOffset * 86_400_000);
    const year = calendar.getUTCFullYear();
    const month = calendar.getUTCMonth() + 1;
    const day = calendar.getUTCDate();
    if (parsed.kind === "weekly" && !parsed.days.includes(calendar.getUTCDay())) continue;
    const candidate = wallClockMs(zone, year, month, day, parsed.hour, parsed.minute);
    if (candidate > fromMs) return candidate;
  }
  throw new Error("no next wall-clock fire time found within 8 days");
}

// interval 从实际时刻滚算（避免漂移累积）；daily/weekly 按 tz 墙钟对齐。
export function computeNextFireAt(parsed, tz, fromMs) {
  if (parsed.kind === "interval") return fromMs + parsed.intervalSeconds * 1_000;
  return nextWallClockFire(parsed, tz, fromMs);
}

// ---------------------------------------------------------------------------
// 投影（契约字段逐字对齐）
// ---------------------------------------------------------------------------

export function reminderSummary(db, row) {
  let msgRef = null;
  if (row.msg_id) {
    const message = getMessageById(db, row.msg_id);
    if (message) {
      // DM 频道内部名是 dm:<uuid>:<uuid>，直接 formatTarget 会把 UUID 泄漏到
      // UI；这里解析成 dm:@<agent 显示名>（与 CLI dm:@name 约定一致）。
      const dmInternalName = message.channel_kind === "dm"
        ? message.db_channel_name
        : (message.channel_kind === "thread" && /^dm:[0-9a-fA-F-]{36}:[0-9a-fA-F-]{36}$/i.test(String(message.parent_name || "")))
          ? message.parent_name
          : null;
      const owner = getMemberById(db, row.owner_agent_id);
      const ownerName = owner ? (owner.display_name || owner.name) : null;
      if (dmInternalName && ownerName) {
        msgRef = message.channel_kind === "dm"
          ? `dm:@${ownerName}`
          : `dm:@${ownerName}:${message.short_id}`;
      } else {
        msgRef = formatTarget(
          { kind: message.channel_kind, name: message.db_channel_name, short_id: message.short_id },
          { name: message.parent_name },
        );
      }
    }
  }
  return {
    reminderId: row.id,
    ownerAgentId: row.owner_agent_id,
    title: row.title,
    fireAt: row.fire_at,
    firedAt: row.fired_at || null,
    createdAt: row.created_at,
    status: row.status,
    msgRef,
    msgPermalink: null,
    recurrence: row.repeat_kind
      ? { kind: row.repeat_kind, description: row.repeat_rule }
      : null,
  };
}

export function reminderEventSummary(db, row) {
  const actor = row.actor_id ? getMemberById(db, row.actor_id) : null;
  return {
    eventId: row.id,
    reminderId: row.reminder_id,
    eventType: row.event_type,
    actorType: row.actor_type,
    actorId: row.actor_id || null,
    actorName: actor ? (actor.display_name || actor.name) : null,
    occurredAt: row.occurred_at,
    nextFireAt: row.next_fire_at || null,
    metadata: row.metadata_json ? JSON.parse(row.metadata_json) : null,
  };
}

export function recordReminderEvent(db, {
  reminderId, eventType, actorType, actorId = null,
  nextFireAt = null, metadata = null, occurredAt = now(),
}) {
  const id = uuid();
  db.prepare(
    `INSERT INTO reminder_event
      (id,reminder_id,event_type,actor_type,actor_id,next_fire_at,metadata_json,occurred_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(id, reminderId, eventType, actorType, actorId, nextFireAt,
    metadata ? JSON.stringify(metadata) : null, occurredAt);
  return id;
}

// ---------------------------------------------------------------------------
// CRUD（owner 隔离：跨 owner 一律 404，不泄露他人提醒存在性）
// ---------------------------------------------------------------------------

export function getReminderRow(db, id) {
  return db.prepare("SELECT * FROM reminder WHERE id=?").get(id) || null;
}

export function requireOwnedReminder(db, agent, id) {
  const row = getReminderRow(db, id);
  if (!row || row.owner_agent_id !== agent.id) {
    fail(404, "reminder_not_found", "reminder not found");
  }
  return row;
}

function validTitle(value) {
  const title = typeof value === "string" ? value.trim() : "";
  if (!title) fail(400, "invalid_title", "title must be a non-empty string");
  return title;
}

function validDelaySeconds(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    fail(400, "invalid_delay_seconds", "delaySeconds must be a positive number");
  }
  return value;
}

function validFireAt(value, nowMs) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) fail(400, "invalid_fire_at", "fireAt must be an ISO-8601 timestamp");
  if (ms <= nowMs) fail(400, "invalid_fire_at", "fireAt must be in the future");
  return new Date(ms).toISOString();
}

function resolveRepeat(repeat, tz) {
  const parsed = parseRepeatRule(repeat);
  if (!parsed) return null;
  assertTimeZone(tz);
  if (parsed.kind !== "interval" && !tz) {
    fail(400, "timezone_required", "daily/weekly recurrence requires an IANA tz");
  }
  return parsed;
}

export function createReminder(db, agent, body, { nowMs = Date.now() } = {}) {
  const title = validTitle(body?.title);
  const timing = [body?.fireAt, body?.delaySeconds, body?.repeat]
    .filter((value) => value !== undefined && value !== null && value !== "");
  if (timing.length !== 1) {
    fail(400, "invalid_schedule_time", "exactly one of fireAt, delaySeconds or repeat is required");
  }
  const active = Number(db.prepare(
    "SELECT COUNT(*) AS n FROM reminder WHERE owner_agent_id=? AND status='scheduled'",
  ).get(agent.id).n);
  if (active >= ACTIVE_REMINDER_LIMIT) {
    fail(409, "reminder_limit_exceeded", `at most ${ACTIVE_REMINDER_LIMIT} active reminders per agent`);
  }
  // 锚点消息必填且必须对作者可见（跨频道/跨租户由成员校验拦截）。
  const msgId = typeof body?.msgId === "string" ? body.msgId.trim() : "";
  if (!msgId) fail(400, "msg_anchor_required", "msgId anchor is required");
  const anchor = getMessageById(db, msgId);
  if (!anchor) fail(404, "message_not_found", "anchor message not found");
  assertChannelMember(db, anchor.channel_id, agent.id);
  if (body?.channel) {
    const channel = resolveTarget(db, String(body.channel), { senderId: agent.id });
    if (!channel) fail(404, "channel_not_found", "channel not found");
    assertChannelMember(db, channel.id, agent.id);
    if (channel.id !== anchor.channel_id && channel.id !== anchor.parent_channel_id) {
      fail(400, "invalid_channel", "channel must be the anchor message's channel or its parent");
    }
  }
  let parsed = null;
  let fireAtMs;
  if (body?.repeat) {
    parsed = resolveRepeat(body.repeat, body?.tz);
    fireAtMs = computeNextFireAt(parsed, body?.tz, nowMs);
  } else if (body?.delaySeconds !== undefined && body?.delaySeconds !== null) {
    fireAtMs = nowMs + validDelaySeconds(body.delaySeconds) * 1_000;
  } else {
    fireAtMs = Date.parse(validFireAt(body.fireAt, nowMs));
  }
  assertTimeZone(body?.tz);
  const id = uuid();
  const timestamp = new Date(nowMs).toISOString();
  const fireAt = new Date(fireAtMs).toISOString();
  withTransaction(db, () => {
    db.prepare(
      `INSERT INTO reminder
        (id,owner_agent_id,owner_user_id,title,status,fire_at,repeat_rule,repeat_kind,tz,
         msg_id,channel_id,payload_json,fire_count,created_at,updated_at)
       VALUES (?,?,?,?, 'scheduled', ?,?,?,?,?,?,?,0,?,?)`,
    ).run(
      id, agent.id, agent.creator_id || null, title, fireAt,
      parsed ? parsed.description : null, parsed ? parsed.kind : null,
      body?.tz || null, anchor.id, anchor.channel_id,
      body?.payload !== undefined ? JSON.stringify(body.payload) : null,
      timestamp, timestamp,
    );
    recordReminderEvent(db, {
      reminderId: id,
      eventType: "scheduled",
      actorType: "agent",
      actorId: agent.id,
      nextFireAt: fireAt,
      metadata: parsed ? { repeat: parsed.description, tz: body?.tz || null } : null,
      occurredAt: timestamp,
    });
  });
  return { reminder: reminderSummary(db, getReminderRow(db, id)) };
}

function resolveStatusFilter({ status = null, all = false } = {}) {
  if (all) return [...REMINDER_STATUSES];
  if (status) {
    const statuses = String(status).split(",").map((value) => value.trim()).filter(Boolean);
    if (!statuses.length || statuses.some((value) => !REMINDER_STATUSES.has(value))) {
      fail(400, "invalid_status", "status must be scheduled, fired or canceled (comma separated)");
    }
    return statuses;
  }
  return ["scheduled"];
}

export function listReminders(db, agent, options = {}) {
  const statuses = resolveStatusFilter(options);
  const placeholders = statuses.map(() => "?").join(",");
  const rows = db.prepare(
    `SELECT * FROM reminder WHERE owner_agent_id=? AND status IN (${placeholders})
     ORDER BY created_at DESC, id DESC${limitClause(options)}`,
  ).all(agent.id, ...statuses, ...limitParams(options));
  return rows.map((row) => reminderSummary(db, row));
}

// 分页辅助：limit/offset 可选（CLI 不传则全量），Web 管理端传 pageSize/page。
function hasLimit(options) {
  return Number.isInteger(options.limit) && options.limit > 0;
}
function limitClause(options) {
  return hasLimit(options) ? " LIMIT ? OFFSET ?" : "";
}
function limitParams(options) {
  return hasLimit(options) ? [options.limit, Math.max(0, options.offset || 0)] : [];
}

// 跨 agent 聚合（Web 一级「定时任务」页）：调用方先按归属筛出可见 agent 集合。
export function listRemindersForAgents(db, agentIds, options = {}) {
  if (!agentIds.length) return [];
  const statuses = resolveStatusFilter(options);
  const agentPlaceholders = agentIds.map(() => "?").join(",");
  const statusPlaceholders = statuses.map(() => "?").join(",");
  const rows = db.prepare(
    `SELECT * FROM reminder WHERE owner_agent_id IN (${agentPlaceholders})
       AND status IN (${statusPlaceholders})
     ORDER BY created_at DESC, id DESC${limitClause(options)}`,
  ).all(...agentIds, ...statuses, ...limitParams(options));
  return rows.map((row) => reminderSummary(db, row));
}

// 分页总数（与 listRemindersForAgents 同一过滤口径，不含 limit/offset）。
export function countRemindersForAgents(db, agentIds, options = {}) {
  if (!agentIds.length) return 0;
  const statuses = resolveStatusFilter(options);
  const agentPlaceholders = agentIds.map(() => "?").join(",");
  const statusPlaceholders = statuses.map(() => "?").join(",");
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM reminder WHERE owner_agent_id IN (${agentPlaceholders})
       AND status IN (${statusPlaceholders})`,
  ).get(...agentIds, ...statuses);
  return row.n;
}

export function snoozeReminder(db, agent, id, delaySeconds, { nowMs = Date.now(), actor = null } = {}) {
  const row = requireOwnedReminder(db, agent, id);
  if (row.status === "canceled") {
    fail(409, "invalid_reminder_state", "canceled reminders cannot be snoozed");
  }
  const delay = validDelaySeconds(delaySeconds);
  const fireAt = new Date(nowMs + delay * 1_000).toISOString();
  const timestamp = new Date(nowMs).toISOString();
  const metadata = { delaySeconds: delay, fromStatus: row.status };
  if (actor?.via) metadata.via = actor.via;
  withTransaction(db, () => {
    // fired 的一次性任务 snooze 后复活回 scheduled；周期任务只推迟当前
    // 这一次，repeat_rule 不变，下次 fire 仍按规则滚算（相位不变）。
    db.prepare(
      "UPDATE reminder SET status='scheduled',fire_at=?,updated_at=? WHERE id=?",
    ).run(fireAt, timestamp, row.id);
    recordReminderEvent(db, {
      reminderId: row.id,
      eventType: "snoozed",
      actorType: actor?.type || "agent",
      actorId: actor?.id || agent.id,
      nextFireAt: fireAt,
      metadata,
      occurredAt: timestamp,
    });
  });
  return { reminder: reminderSummary(db, getReminderRow(db, row.id)) };
}

export function updateReminder(db, agent, id, body, { nowMs = Date.now() } = {}) {
  const row = requireOwnedReminder(db, agent, id);
  if (row.status !== "scheduled") {
    fail(409, "invalid_reminder_state", "only scheduled reminders can be updated");
  }
  const changes = {};
  let repeatRule = row.repeat_rule;
  let repeatKind = row.repeat_kind;
  let tz = row.tz;
  let fireAt = row.fire_at;
  const has = (key) => body?.[key] !== undefined && body?.[key] !== null;
  if (!["title", "fireAt", "delaySeconds", "repeat", "tz"].some(has)) {
    fail(400, "empty_update", "at least one of title, fireAt, delaySeconds, repeat, tz is required");
  }
  let title = row.title;
  if (has("title")) {
    title = validTitle(body.title);
    changes.title = title;
  }
  if (has("repeat")) {
    const parsed = resolveRepeat(body.repeat, has("tz") ? body.tz : row.tz);
    repeatRule = parsed.description;
    repeatKind = parsed.kind;
    tz = (has("tz") ? body.tz : row.tz) || null;
    fireAt = new Date(computeNextFireAt(parsed, tz, nowMs)).toISOString();
    changes.repeat = repeatRule;
    changes.fireAt = fireAt;
  } else if (has("fireAt")) {
    fireAt = validFireAt(body.fireAt, nowMs);
    changes.fireAt = fireAt;
  } else if (has("delaySeconds")) {
    fireAt = new Date(nowMs + validDelaySeconds(body.delaySeconds) * 1_000).toISOString();
    changes.fireAt = fireAt;
  } else if (has("tz")) {
    assertTimeZone(body.tz);
    tz = body.tz;
    changes.tz = tz;
    if (repeatKind === "daily" || repeatKind === "weekly") {
      const parsed = parseRepeatRule(repeatRule);
      fireAt = new Date(computeNextFireAt(parsed, tz, nowMs)).toISOString();
      changes.fireAt = fireAt;
    }
  }
  const timestamp = new Date(nowMs).toISOString();
  withTransaction(db, () => {
    db.prepare(
      "UPDATE reminder SET title=?,fire_at=?,repeat_rule=?,repeat_kind=?,tz=?,updated_at=? WHERE id=?",
    ).run(title, fireAt, repeatRule, repeatKind, tz, timestamp, row.id);
    recordReminderEvent(db, {
      reminderId: row.id,
      eventType: "updated",
      actorType: "agent",
      actorId: agent.id,
      nextFireAt: fireAt,
      metadata: changes,
      occurredAt: timestamp,
    });
  });
  return { reminder: reminderSummary(db, getReminderRow(db, row.id)) };
}

export function cancelReminder(db, agent, id, { nowMs = Date.now(), actor = null } = {}) {
  const row = requireOwnedReminder(db, agent, id);
  if (row.status === "canceled") {
    fail(409, "reminder_already_canceled", "reminder is already canceled");
  }
  const timestamp = new Date(nowMs).toISOString();
  withTransaction(db, () => {
    db.prepare("UPDATE reminder SET status='canceled',updated_at=? WHERE id=?")
      .run(timestamp, row.id);
    recordReminderEvent(db, {
      reminderId: row.id,
      eventType: "canceled",
      actorType: actor?.type || "agent",
      actorId: actor?.id || agent.id,
      metadata: actor?.via ? { via: actor.via } : null,
      occurredAt: timestamp,
    });
  });
  return { reminder: reminderSummary(db, getReminderRow(db, row.id)) };
}

export function listReminderEvents(db, agent, id) {
  requireOwnedReminder(db, agent, id);
  return db.prepare(
    "SELECT * FROM reminder_event WHERE reminder_id=? ORDER BY occurred_at, rowid",
  ).all(id).map((row) => reminderEventSummary(db, row));
}

// ---------------------------------------------------------------------------
// inbox app 项（daemonApiInboxAppItemSchema）与 ack 结算
// ---------------------------------------------------------------------------

export const REMINDER_APP_ID = "system.reminder";
export const REMINDER_NOTIFICATION_CLASS = "due";

export function reminderItemId(reminderId, revision) {
  return `reminder:${reminderId}:${revision}`;
}

function ackedRevisions(db, agentId) {
  const rows = db.prepare(
    `SELECT ra.reminder_id, ra.revision FROM reminder_ack ra
     JOIN reminder r ON r.id = ra.reminder_id
     WHERE r.owner_agent_id=?`,
  ).all(agentId);
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.reminder_id)) map.set(row.reminder_id, new Set());
    map.get(row.reminder_id).add(Number(row.revision));
  }
  return map;
}

// 已到期且未 ack 的提醒：枚举 revision 1..fire_count 中无 ack 行的项。
// 周期任务多次 fire 产生多 revision 并存，逐次结算。
export function pendingReminderAppItems(db, agentId) {
  const rows = db.prepare(
    "SELECT * FROM reminder WHERE owner_agent_id=? AND fire_count>0 AND status<>'canceled' ORDER BY created_at, id",
  ).all(agentId);
  const acked = ackedRevisions(db, agentId);
  const items = [];
  for (const row of rows) {
    const done = acked.get(row.id) || new Set();
    const fireCount = Number(row.fire_count);
    const createdAtMs = Date.parse(row.fired_at || row.updated_at) || 0;
    for (let revision = 1; revision <= fireCount; revision += 1) {
      if (done.has(revision)) continue;
      items.push({
        source: "app",
        itemId: reminderItemId(row.id, revision),
        appId: REMINDER_APP_ID,
        notificationClass: REMINDER_NOTIFICATION_CLASS,
        sourceRef: { kind: "reminder", id: row.id, revision: String(revision) },
        primaryAction: { kind: "run_command", commandId: "reminder.log" },
        actionCli: `raft reminder log --id ${row.id}`,
        retention: "until_explicit_ack",
        title: row.title,
        summary: `Reminder due: ${row.title}`,
        createdAtMs,
      });
    }
  }
  return items;
}

export function acknowledgedReminderSources(db, agentId) {
  return db.prepare(
    `SELECT ra.*, r.owner_agent_id FROM reminder_ack ra
     JOIN reminder r ON r.id = ra.reminder_id
     WHERE r.owner_agent_id=? ORDER BY ra.acknowledged_at, ra.reminder_id, ra.revision`,
  ).all(agentId).map((row) => ({
    appId: REMINDER_APP_ID,
    notificationClass: REMINDER_NOTIFICATION_CLASS,
    sourceRef: { kind: "reminder", id: row.reminder_id, revision: String(Number(row.revision)) },
    itemId: row.item_id,
    acknowledgedAtMs: Date.parse(row.acknowledged_at) || 0,
    ownerAgentId: row.owner_agent_id,
  }));
}

export function parseReminderItemId(itemId) {
  const match = String(itemId || "").match(/^reminder:([^:]+):(\d+)$/);
  if (!match) return null;
  return { reminderId: match[1], revision: Number(match[2]) };
}

// 幂等 ack；返回真实剩余 app 项数。非本人提醒 → 404（不泄露存在性）。
export function ackReminderItem(db, agent, itemId) {
  const parsed = parseReminderItemId(itemId);
  if (!parsed) fail(400, "invalid_item_id", "itemId must be reminder:<id>:<revision>");
  const row = requireOwnedReminder(db, agent, parsed.reminderId);
  if (parsed.revision < 1 || parsed.revision > Number(row.fire_count)) {
    fail(400, "invalid_source_revision", "revision has not fired yet");
  }
  db.prepare(
    `INSERT INTO reminder_ack (reminder_id,revision,item_id,acknowledged_at)
     VALUES (?,?,?,?) ON CONFLICT(reminder_id,revision) DO NOTHING`,
  ).run(row.id, parsed.revision, reminderItemId(row.id, parsed.revision), now());
  return { ok: true, itemId, remaining_app_items: pendingReminderAppItems(db, agent.id).length };
}