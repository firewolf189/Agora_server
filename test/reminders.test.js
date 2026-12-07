import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/index.js";
import { addChannelMember, GENERAL_CHANNEL_ID } from "../src/channels.js";
import { mintAgentToken, upsertMember, listMembers } from "../src/members.js";
import {
  computeNextFireAt,
  nextWallClockFire,
  parseRepeatRule,
  pendingReminderAppItems,
} from "../src/reminders.js";
import { createReminderScheduler, fireReminder, SYSTEM_SENDER_ID } from "../src/reminderScheduler.js";

async function agentRequest(base, token, path, options = {}) {
  const response = await fetch(`${base}${path}`, {
    method: options.method || "GET",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { status: response.status, body: await response.json() };
}

function startApp(t, options = {}) {
  const app = createApp({ dbPath: ":memory:", ...options });
  const ready = new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => app.close());
  return { app, ready, base: () => `http://127.0.0.1:${app.server.address().port}` };
}

function makeAgent(app, name, index) {
  const token = mintAgentToken(index);
  const agent = upsertMember(app.db, { kind: "agent", name, credentialKey: token });
  addChannelMember(app.db, GENERAL_CHANNEL_ID, agent.id);
  return { agent, token };
}

async function anchorMessage(base, token) {
  const sent = await agentRequest(base, token, "/internal/agent-api/send", {
    method: "POST", body: { target: "#ALL", content: "reminder anchor" },
  });
  assert.equal(sent.status, 200);
  return sent.body.messageId;
}

async function schedule(base, token, body) {
  return agentRequest(base, token, "/internal/agent-api/reminders", { method: "POST", body });
}

// ---------------------------------------------------------------------------
// 1. recurrence 解析与时区边界
// ---------------------------------------------------------------------------

test("recurrence parser accepts every/daily/weekly and rejects the rest", () => {
  assert.deepEqual(parseRepeatRule("every:5m"), { kind: "interval", intervalSeconds: 300, description: "every:5m" });
  assert.deepEqual(parseRepeatRule("daily@09:00"), { kind: "daily", hour: 9, minute: 0, description: "daily@09:00" });
  const weekly = parseRepeatRule("weekly:mon,fri@09:00");
  assert.equal(weekly.kind, "weekly");
  assert.deepEqual(weekly.days, [1, 5]);
  assert.equal(parseRepeatRule(null), null);
  for (const bad of ["every:1s", "every:400d", "every:0m", "daily@25:00", "daily@09:60",
    "weekly:funday@09:00", "cron:0 9 * * 1", "hourly"]) {
    assert.throws(() => parseRepeatRule(bad), (error) => error.code === "invalid_repeat_rule", bad);
  }
});

test("interval rolls from the actual fire moment; wall clock aligns to tz", () => {
  const base = Date.parse("2026-11-13T10:00:00.000Z");
  const interval = parseRepeatRule("every:1m");
  assert.equal(computeNextFireAt(interval, null, base), base + 60_000);
  // Asia/Shanghai 18:00 已过 09:00 → 次日 09:00 本地 = 01:00Z。
  const daily = parseRepeatRule("daily@09:00");
  assert.equal(computeNextFireAt(daily, "Asia/Shanghai", base), Date.parse("2026-11-14T01:00:00.000Z"));
  // 周五 18:00 本地，weekly:mon → 下周一 09:00 本地。
  const weekly = parseRepeatRule("weekly:mon@09:00");
  assert.equal(computeNextFireAt(weekly, "Asia/Shanghai", base), Date.parse("2026-11-16T01:00:00.000Z"));
  // 今天未到 09:00（本地 08:00 = 00:00Z）→ 今天。
  const morning = Date.parse("2026-11-13T00:00:00.000Z");
  assert.equal(computeNextFireAt(daily, "Asia/Shanghai", morning), Date.parse("2026-11-13T01:00:00.000Z"));
});

test("DST gap wall clock slips to the next valid instant", () => {
  // America/New_York 2026-03-08 02:30 不存在（春令时跳变）→ 顺延 03:30 本地。
  const parsed = parseRepeatRule("daily@02:30");
  const from = Date.parse("2026-03-07T12:00:00.000Z");
  const next = nextWallClockFire(parsed, "America/New_York", from);
  assert.equal(next, Date.parse("2026-03-08T07:30:00.000Z"));
});

// ---------------------------------------------------------------------------
// 2. API 契约、校验与隔离
// ---------------------------------------------------------------------------

test("schedule returns the contract summary and validates inputs", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const { agent, token } = makeAgent(app, "owner", 1);
  const msgId = await anchorMessage(base(), token);
  const created = await schedule(base(), token, { title: "standup", delaySeconds: 60, msgId });
  assert.equal(created.status, 201);
  const reminder = created.body.reminder;
  assert.deepEqual(Object.keys(reminder).sort(), [
    "createdAt", "fireAt", "firedAt", "msgPermalink", "msgRef",
    "ownerAgentId", "recurrence", "reminderId", "status", "title",
  ].sort());
  assert.equal(reminder.ownerAgentId, agent.id);
  assert.equal(reminder.status, "scheduled");
  assert.equal(reminder.firedAt, null);
  assert.equal(reminder.msgRef, "#ALL");
  assert.equal(reminder.msgPermalink, null);
  assert.equal(reminder.recurrence, null);
  assert.equal(Date.parse(reminder.fireAt) > Date.now(), true);

  assert.equal((await schedule(base(), token, { title: "x", delaySeconds: 60 })).status, 400);
  const both = await schedule(base(), token, { title: "x", delaySeconds: 60, fireAt: "2027-01-01T00:00:00Z", msgId });
  assert.equal(both.status, 400);
  assert.equal(both.body.code, "invalid_schedule_time");
  const past = await schedule(base(), token, { title: "x", fireAt: "2020-01-01T00:00:00Z", msgId });
  assert.equal(past.body.code, "invalid_fire_at");
  const badRepeat = await schedule(base(), token, { title: "x", repeat: "hourly", msgId });
  assert.equal(badRepeat.body.code, "invalid_repeat_rule");
  const noTz = await schedule(base(), token, { title: "x", repeat: "daily@09:00", msgId });
  assert.equal(noTz.body.code, "timezone_required");
  const badTz = await schedule(base(), token, { title: "x", delaySeconds: 60, msgId, tz: "Mars/Olympus" });
  assert.equal(badTz.body.code, "invalid_timezone");
  const badAnchor = await schedule(base(), token, { title: "x", delaySeconds: 60, msgId: "missing-message" });
  assert.equal(badAnchor.status, 404);
  const recurring = await schedule(base(), token, { title: "daily", repeat: "every:1m", msgId });
  assert.deepEqual(recurring.body.reminder.recurrence, { kind: "interval", description: "every:1m" });
});

test("reminders are owner-isolated and capped at 100 active", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const { token: tokenA } = makeAgent(app, "owner-a", 1);
  const { token: tokenB } = makeAgent(app, "owner-b", 2);
  const msgId = await anchorMessage(base(), tokenA);
  const created = await schedule(base(), tokenA, { title: "private", delaySeconds: 60, msgId });
  const id = created.body.reminder.reminderId;

  const listB = await agentRequest(base(), tokenB, "/internal/agent-api/reminders");
  assert.deepEqual(listB.body.reminders, []);
  const cancelB = await agentRequest(base(), tokenB, `/internal/agent-api/reminders/${id}`, { method: "DELETE" });
  assert.equal(cancelB.status, 404);
  assert.equal(cancelB.body.code, "reminder_not_found");
  const logB = await agentRequest(base(), tokenB, `/internal/agent-api/reminders/${id}/log`);
  assert.equal(logB.status, 404);

  // 直接落库填满 100 条活跃提醒，第 101 条 API 创建 → 409。
  const timestamp = new Date().toISOString();
  const insert = app.db.prepare(
    `INSERT INTO reminder (id,owner_agent_id,title,status,fire_at,created_at,updated_at)
     VALUES (?,?,?, 'scheduled', ?,?,?)`,
  );
  const ownerA = upsertMember(app.db, { kind: "agent", name: "owner-a", credentialKey: tokenA });
  for (let index = 0; index < 99; index += 1) {
    insert.run(`bulk-${index}`, ownerA.id, `bulk ${index}`, "2027-01-01T00:00:00.000Z", timestamp, timestamp);
  }
  const overflow = await schedule(base(), tokenA, { title: "one too many", delaySeconds: 60, msgId });
  assert.equal(overflow.status, 409);
  assert.equal(overflow.body.code, "reminder_limit_exceeded");
});

// ---------------------------------------------------------------------------
// 3. 生命周期：snooze / update / cancel / log / list
// ---------------------------------------------------------------------------

test("lifecycle chain writes auditable events and enforces state rules", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const { token } = makeAgent(app, "lifecycle", 1);
  const msgId = await anchorMessage(base(), token);
  const created = await schedule(base(), token, { title: "report", delaySeconds: 60, msgId });
  const id = created.body.reminder.reminderId;

  const snoozed = await agentRequest(base(), token, `/internal/agent-api/reminders/${id}/snooze`, {
    method: "POST", body: { delaySeconds: 300 },
  });
  assert.equal(snoozed.status, 200);
  assert.equal(snoozed.body.reminder.status, "scheduled");
  assert.equal(Date.parse(snoozed.body.reminder.fireAt) > Date.parse(created.body.reminder.fireAt), true);
  const badSnooze = await agentRequest(base(), token, `/internal/agent-api/reminders/${id}/snooze`, {
    method: "POST", body: { delaySeconds: -5 },
  });
  assert.equal(badSnooze.body.code, "invalid_delay_seconds");

  const updated = await agentRequest(base(), token, `/internal/agent-api/reminders/${id}`, {
    method: "PATCH", body: { title: "weekly report", repeat: "every:5m" },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.reminder.title, "weekly report");
  assert.deepEqual(updated.body.reminder.recurrence, { kind: "interval", description: "every:5m" });

  const canceled = await agentRequest(base(), token, `/internal/agent-api/reminders/${id}`, { method: "DELETE" });
  assert.equal(canceled.body.reminder.status, "canceled");
  const again = await agentRequest(base(), token, `/internal/agent-api/reminders/${id}`, { method: "DELETE" });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "reminder_already_canceled");
  const updateCanceled = await agentRequest(base(), token, `/internal/agent-api/reminders/${id}`, {
    method: "PATCH", body: { title: "nope" },
  });
  assert.equal(updateCanceled.status, 409);
  assert.equal(updateCanceled.body.code, "invalid_reminder_state");

  const log = await agentRequest(base(), token, `/internal/agent-api/reminders/${id}/log`);
  assert.deepEqual(log.body.events.map((event) => event.eventType), ["scheduled", "snoozed", "updated", "canceled"]);
  for (const event of log.body.events) {
    assert.equal(event.actorType, "agent");
    assert.equal(event.reminderId, id);
    assert.ok(event.eventId);
    assert.ok(event.occurredAt);
  }

  const defaultList = await agentRequest(base(), token, "/internal/agent-api/reminders");
  assert.deepEqual(defaultList.body.reminders, []);
  const filtered = await agentRequest(base(), token, "/internal/agent-api/reminders?status=canceled");
  assert.equal(filtered.body.reminders.length, 1);
  const all = await agentRequest(base(), token, "/internal/agent-api/reminders?all=true");
  assert.equal(all.body.reminders.length, 1);
  const badStatus = await agentRequest(base(), token, "/internal/agent-api/reminders?status=bogus");
  assert.equal(badStatus.body.code, "invalid_status");
});

// ---------------------------------------------------------------------------
// 4. 触发引擎（可控时钟）
// ---------------------------------------------------------------------------

test("one-shot fire settles to fired, wakes only the author via system receipt", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const { agent, token } = makeAgent(app, "fire-once", 1);
  const { token: otherToken } = makeAgent(app, "bystander", 2);
  const msgId = await anchorMessage(base(), token);
  const created = await schedule(base(), token, { title: "ping", delaySeconds: 60, msgId, payload: { k: 1 } });
  const id = created.body.reminder.reminderId;
  const dueMs = Date.parse(created.body.reminder.fireAt) + 1_000;

  const fired = fireReminder(app.db, app.hub, id, { nowMs: dueMs });
  assert.equal(fired.status, "fired");
  assert.equal(fired.fireCount, 1);
  assert.equal(fired.overdue, false);
  assert.ok(fired.receiptMessageId);
  const receipt = app.db.prepare("SELECT * FROM message WHERE id=?").get(fired.receiptMessageId);
  assert.equal(receipt.sender_type, "system");
  assert.equal(receipt.sender_id, SYSTEM_SENDER_ID);
  assert.match(receipt.content, /Reminder fired: "ping"/);
  assert.match(receipt.content, /payload=\{"k":1\}/);
  const deliveries = app.db.prepare("SELECT * FROM delivery WHERE message_id=?").all(fired.receiptMessageId);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].agent_id, agent.id);
  assert.equal(deliveries[0].route_detail, "reminder_fire");
  // 再 fire 已终态 → null；system sender 不污染名册。
  assert.equal(fireReminder(app.db, app.hub, id, { nowMs: dueMs + 1_000 }), null);
  assert.equal(listMembers(app.db, "agent").some((member) => member.name === "system"), false);
  const inboxOther = await agentRequest(base(), otherToken, "/internal/agent-api/inbox");
  assert.equal(inboxOther.body.pending_app_items, 0);
});

test("recurring fire rolls forward and merges missed runs", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const { token } = makeAgent(app, "recurring", 1);
  const msgId = await anchorMessage(base(), token);
  const created = await schedule(base(), token, { title: "tick", repeat: "every:1m", msgId });
  const id = created.body.reminder.reminderId;
  const firstDue = Date.parse(created.body.reminder.fireAt);

  const first = fireReminder(app.db, app.hub, id, { nowMs: firstDue });
  assert.equal(first.status, "scheduled");
  assert.equal(first.fireCount, 1);
  assert.equal(Date.parse(first.nextFireAt), firstDue + 60_000);
  // 停机超过两个周期后补发：只 fire 一次，missed_count=2，滚到 now 之后。
  const lateMs = firstDue + 200_000;
  const merged = fireReminder(app.db, app.hub, id, { nowMs: lateMs });
  assert.equal(merged.fireCount, 2);
  assert.equal(merged.missedCount, 2);
  assert.equal(Date.parse(merged.nextFireAt), lateMs + 60_000);
  const events = app.db.prepare(
    "SELECT metadata_json FROM reminder_event WHERE reminder_id=? AND event_type='fired' ORDER BY occurred_at, rowid",
  ).all(id);
  assert.equal(JSON.parse(events[1].metadata_json).missed_count, 2);
});

test("overdue one-shot marks OVERDUE; unavailable anchor degrades to inbox only", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const { token } = makeAgent(app, "degrade", 1);
  const msgId = await anchorMessage(base(), token);
  const overdue = await schedule(base(), token, { title: "late", delaySeconds: 60, msgId });
  const overdueId = overdue.body.reminder.reminderId;
  const lateMs = Date.parse(overdue.body.reminder.fireAt) + 120_000;
  const firedLate = fireReminder(app.db, app.hub, overdueId, { nowMs: lateMs });
  assert.equal(firedLate.overdue, true);
  const receipt = app.db.prepare("SELECT content FROM message WHERE id=?").get(firedLate.receiptMessageId);
  assert.match(receipt.content, /OVERDUE/);

  const degraded = await schedule(base(), token, { title: "no anchor", delaySeconds: 60, msgId });
  const degradedId = degraded.body.reminder.reminderId;
  app.db.prepare("UPDATE channel SET archived_at=? WHERE id=?")
    .run(new Date().toISOString(), GENERAL_CHANNEL_ID);
  const firedDegraded = fireReminder(app.db, app.hub, degradedId, {
    nowMs: Date.parse(degraded.body.reminder.fireAt) + 1_000,
  });
  assert.equal(firedDegraded.anchorUnavailable, true);
  assert.equal(firedDegraded.receiptMessageId, null);
  assert.equal(pendingReminderAppItems(app.db, degraded.body.reminder.ownerAgentId).length, 2);
  const event = app.db.prepare(
    "SELECT metadata_json FROM reminder_event WHERE reminder_id=? AND event_type='fired'",
  ).get(degradedId);
  assert.equal(JSON.parse(event.metadata_json).anchor_unavailable, true);
});

test("scheduler tick honors the 50-item batch cap and startup recovery", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const { agent, token } = makeAgent(app, "batch", 1);
  const msgId = await anchorMessage(base(), token);
  const timestamp = new Date().toISOString();
  const insert = app.db.prepare(
    `INSERT INTO reminder (id,owner_agent_id,title,status,fire_at,msg_id,channel_id,created_at,updated_at)
     VALUES (?,?,?, 'scheduled', ?,?,?,?,?)`,
  );
  for (let index = 0; index < 55; index += 1) {
    insert.run(`batch-${index}`, agent.id, `batch ${index}`, "2026-11-13T00:00:00.000Z",
      msgId, GENERAL_CHANNEL_ID, timestamp, timestamp);
  }
  const scheduler = createReminderScheduler({ db: app.db, hub: app.hub, nowFn: () => Date.parse("2026-11-13T00:01:00.000Z") });
  assert.equal(scheduler.tick(), 50);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM reminder WHERE status='fired'").get().n, 50);
  assert.equal(scheduler.tick(), 5);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM reminder WHERE status='scheduled'").get().n, 0);
});

// ---------------------------------------------------------------------------
// 5. inbox 集成与 ack 结算
// ---------------------------------------------------------------------------

test("inbox exposes app items per revision and ack settles them idempotently", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const { agent, token } = makeAgent(app, "inbox", 1);
  const msgId = await anchorMessage(base(), token);
  const created = await schedule(base(), token, { title: "due soon", repeat: "every:1m", msgId });
  const id = created.body.reminder.reminderId;
  const firstDue = Date.parse(created.body.reminder.fireAt);
  fireReminder(app.db, app.hub, id, { nowMs: firstDue });

  const inbox = await agentRequest(base(), token, "/internal/agent-api/inbox");
  assert.equal(inbox.body.pending_app_items, 1);
  const item = inbox.body.items.find((entry) => entry.source === "app");
  assert.equal(item.itemId, `reminder:${id}:1`);
  assert.equal(item.appId, "system.reminder");
  assert.equal(item.notificationClass, "due");
  assert.deepEqual(item.sourceRef, { kind: "reminder", id, revision: "1" });
  assert.equal(item.retention, "until_explicit_ack");
  assert.equal(item.actionCli, `raft reminder log --id ${id}`);
  assert.equal(item.title, "due soon");
  assert.ok(item.primaryAction.kind);

  const ack = await agentRequest(base(), token, "/internal/agent-api/inbox/ack", {
    method: "POST", body: { itemId: item.itemId },
  });
  assert.equal(ack.status, 200);
  assert.equal(ack.body.remaining_app_items, 0);
  const ackAgain = await agentRequest(base(), token, "/internal/agent-api/inbox/ack", {
    method: "POST", body: { itemId: item.itemId },
  });
  assert.equal(ackAgain.body.remaining_app_items, 0);
  const after = await agentRequest(base(), token, "/internal/agent-api/inbox");
  assert.equal(after.body.pending_app_items, 0);
  assert.equal(after.body.acknowledged_app_sources.length, 1);
  assert.equal(after.body.acknowledged_app_sources[0].itemId, item.itemId);
  assert.equal(after.body.acknowledged_app_sources[0].ownerAgentId, agent.id);

  // 第二次 fire → 新 revision 并存；ack 旧 revision 不影响新项。
  fireReminder(app.db, app.hub, id, { nowMs: firstDue + 60_000 });
  const second = await agentRequest(base(), token, "/internal/agent-api/inbox");
  assert.equal(second.body.pending_app_items, 1);
  assert.equal(second.body.items.find((entry) => entry.source === "app").itemId, `reminder:${id}:2`);
  const stale = await agentRequest(base(), token, "/internal/agent-api/inbox/ack", {
    method: "POST", body: { itemId: `reminder:${id}:9` },
  });
  assert.equal(stale.status, 400);
  assert.equal(stale.body.code, "invalid_source_revision");
  // 非 reminder itemId 维持现状。
  const opaque = await agentRequest(base(), token, "/internal/agent-api/inbox/ack", {
    method: "POST", body: { itemId: "some-other-app-item" },
  });
  assert.equal(opaque.body.remaining_app_items, 0);
});

test("fired one-shot snooze revives to scheduled", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const { token } = makeAgent(app, "revive", 1);
  const msgId = await anchorMessage(base(), token);
  const created = await schedule(base(), token, { title: "revive me", delaySeconds: 60, msgId });
  const id = created.body.reminder.reminderId;
  fireReminder(app.db, app.hub, id, { nowMs: Date.parse(created.body.reminder.fireAt) + 1_000 });
  const snoozed = await agentRequest(base(), token, `/internal/agent-api/reminders/${id}/snooze`, {
    method: "POST", body: { delaySeconds: 120 },
  });
  assert.equal(snoozed.body.reminder.status, "scheduled");
  assert.equal(Date.parse(snoozed.body.reminder.fireAt) > Date.now(), true);
  const log = await agentRequest(base(), token, `/internal/agent-api/reminders/${id}/log`);
  // 可控时钟下 fired 的 occurredAt 是模拟未来时刻，按集合断言。
  const types = log.body.events.map((event) => event.eventType);
  assert.deepEqual([...types].sort(), ["fired", "scheduled", "snoozed"]);
  const firedEvent = log.body.events.find((event) => event.eventType === "fired");
  assert.equal(firedEvent.actorType, "system");
  const snoozedEvent = log.body.events.find((event) => event.eventType === "snoozed");
  assert.equal(snoozedEvent.metadata.fromStatus, "fired");
});

// ---------------------------------------------------------------------------
// 6. 重启恢复：停机期间错过的一次性任务启动即补发（OVERDUE）
// ---------------------------------------------------------------------------

test("restart recovers overdue reminders on the first scheduler pass", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-reminder-"));
  const dbPath = path.join(dir, "restart.sqlite");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = createApp({ dbPath });
  await new Promise((resolve) => first.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${first.server.address().port}`;
  const { agent, token } = makeAgent(first, "restart", 1);
  const msgId = await anchorMessage(base, token);
  const created = await schedule(base, token, { title: "survive restart", delaySeconds: 60, msgId });
  const id = created.body.reminder.reminderId;
  // 模拟停机期间到期：直接把 fire_at 拨到过去后关库。
  first.db.prepare("UPDATE reminder SET fire_at=? WHERE id=?")
    .run(new Date(Date.now() - 120_000).toISOString(), id);
  await first.close();

  const second = createApp({ dbPath });
  t.after(() => second.close());
  const row = second.db.prepare("SELECT * FROM reminder WHERE id=?").get(id);
  assert.equal(row.status, "fired");
  assert.equal(Number(row.fire_count), 1);
  const receipt = second.db.prepare(
    "SELECT * FROM message WHERE sender_type='system' ORDER BY created_at DESC LIMIT 1",
  ).get();
  assert.match(receipt.content, /OVERDUE/);
  assert.equal(pendingReminderAppItems(second.db, agent.id).length, 1);
});