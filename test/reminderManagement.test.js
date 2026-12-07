import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/index.js";
import { ensureGeneral } from "../src/channels.js";
import { mintAgentToken, upsertMember } from "../src/members.js";
import { fireReminder } from "../src/reminderScheduler.js";
import { adminToken } from "./authHelper.js";

async function request(base, token, path, options = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${base}${path}`, {
    method: options.method || "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { status: response.status, body: await response.json() };
}

function startApp(t) {
  const app = createApp({ dbPath: ":memory:" });
  const ready = new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => app.close());
  return { app, ready, base: () => `http://127.0.0.1:${app.server.address().port}` };
}

async function registerUser(base, email) {
  const registered = await request(base, null, "/api/auth/register", {
    method: "POST", body: { email, password: "password123", displayName: email.split("@")[0], acceptedTerms: true },
  });
  assert.equal(registered.status, 201);
  return { token: registered.body.token, humanId: registered.body.user.id };
}

function makeAgent(app, name, index, creatorId) {
  const token = mintAgentToken(index);
  const agent = upsertMember(app.db, { kind: "agent", name, credentialKey: token, creatorId });
  // 多用户世界：每个用户各自一个 #ALL，ensureGeneral 同步本域 agent 入频道。
  ensureGeneral(app.db, creatorId);
  return { agent, token };
}

// agent 经 CLI API 创建一条提醒（锚点 + schedule），返回 reminderId。
async function seedReminder(base, agentToken) {
  const sent = await request(base, agentToken, "/internal/agent-api/send", {
    method: "POST", body: { target: "#ALL", content: "anchor" },
  });
  assert.equal(sent.status, 200);
  const created = await request(base, agentToken, "/internal/agent-api/reminders", {
    method: "POST", body: { title: "web-managed", delaySeconds: 3600, msgId: sent.body.messageId },
  });
  assert.equal(created.status, 201);
  return created.body.reminder.reminderId;
}

// ---------------------------------------------------------------------------
// 权限
// ---------------------------------------------------------------------------

test("owner lists and reads log; anonymous is rejected", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const owner = await registerUser(base(), "owner@example.com");
  const { agent, token } = makeAgent(app, "owned", 1, owner.humanId);
  const reminderId = await seedReminder(base(), token);

  const anonymous = await request(base(), null, `/api/agents/${agent.id}/reminders`);
  assert.equal(anonymous.status, 401);

  const listed = await request(base(), owner.token, `/api/agents/${agent.id}/reminders`);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.reminders.length, 1);
  const summary = listed.body.reminders[0];
  assert.deepEqual(Object.keys(summary).sort(), [
    "createdAt", "fireAt", "firedAt", "msgPermalink", "msgRef",
    "ownerAgentId", "recurrence", "reminderId", "status", "title",
  ]);
  assert.equal(summary.reminderId, reminderId);
  assert.equal(summary.status, "scheduled");

  const log = await request(base(), owner.token, `/api/agents/${agent.id}/reminders/${reminderId}/log`);
  assert.equal(log.status, 200);
  assert.deepEqual(log.body.events.map((event) => event.eventType), ["scheduled"]);
});

test("non-owner gets 404; admin manages any agent; cross-agent reminder is 404", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const owner = await registerUser(base(), "owner@example.com");
  const stranger = await registerUser(base(), "stranger@example.com");
  const { agent: agentA, token: tokenA } = makeAgent(app, "alpha", 1, owner.humanId);
  const { agent: agentB } = makeAgent(app, "beta", 2, owner.humanId);
  const reminderId = await seedReminder(base(), tokenA);

  const denied = await request(base(), stranger.token, `/api/agents/${agentA.id}/reminders`);
  assert.equal(denied.status, 404);
  assert.equal(denied.body.code, "agent_not_found");
  const deniedCancel = await request(base(), stranger.token, `/api/agents/${agentA.id}/reminders/${reminderId}`, { method: "DELETE" });
  assert.equal(deniedCancel.status, 404);

  const admin = adminToken(app);
  const adminList = await request(base(), admin, `/api/agents/${agentA.id}/reminders`);
  assert.equal(adminList.status, 200);
  assert.equal(adminList.body.reminders.length, 1);

  // reminder 不属于 agentB → 404（admin 也一样）。
  const cross = await request(base(), admin, `/api/agents/${agentB.id}/reminders/${reminderId}/log`);
  assert.equal(cross.status, 404);
  assert.equal(cross.body.code, "reminder_not_found");

  // 不存在的 agent / 人类成员 id → 404。
  const missing = await request(base(), admin, "/api/agents/no-such-agent/reminders");
  assert.equal(missing.status, 404);
  const humanTarget = await request(base(), admin, `/api/agents/${owner.humanId}/reminders`);
  assert.equal(humanTarget.status, 404);
});

// ---------------------------------------------------------------------------
// 操作语义与留痕
// ---------------------------------------------------------------------------

test("human cancel leaves a human actor trail visible to the agent", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const owner = await registerUser(base(), "owner@example.com");
  const { agent, token } = makeAgent(app, "owned", 1, owner.humanId);
  const reminderId = await seedReminder(base(), token);

  const canceled = await request(base(), owner.token, `/api/agents/${agent.id}/reminders/${reminderId}`, { method: "DELETE" });
  assert.equal(canceled.status, 200);
  assert.equal(canceled.body.reminder.status, "canceled");

  const again = await request(base(), owner.token, `/api/agents/${agent.id}/reminders/${reminderId}`, { method: "DELETE" });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "reminder_already_canceled");

  // agent 侧 CLI log 看到 human 留痕。
  const agentLog = await request(base(), token, `/internal/agent-api/reminders/${reminderId}/log`);
  assert.equal(agentLog.status, 200);
  const event = agentLog.body.events.find((item) => item.eventType === "canceled");
  assert.equal(event.actorType, "human");
  assert.equal(event.actorId, owner.humanId);
  assert.equal(event.metadata.via, "web");
});

test("human snooze validates delay and records fromStatus; canceled cannot snooze", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const owner = await registerUser(base(), "owner@example.com");
  const { agent, token } = makeAgent(app, "owned", 1, owner.humanId);
  const reminderId = await seedReminder(base(), token);
  const path = `/api/agents/${agent.id}/reminders/${reminderId}`;

  const invalid = await request(base(), owner.token, `${path}/snooze`, { method: "POST", body: { delaySeconds: 0 } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_delay_seconds");

  const before = Date.now();
  const snoozed = await request(base(), owner.token, `${path}/snooze`, { method: "POST", body: { delaySeconds: 900 } });
  assert.equal(snoozed.status, 200);
  assert.equal(snoozed.body.reminder.status, "scheduled");
  assert.ok(Date.parse(snoozed.body.reminder.fireAt) >= before + 900_000);

  const log = await request(base(), owner.token, `${path}/log`);
  const event = log.body.events.find((item) => item.eventType === "snoozed");
  assert.equal(event.actorType, "human");
  assert.equal(event.metadata.via, "web");
  assert.equal(event.metadata.fromStatus, "scheduled");
  assert.equal(event.metadata.delaySeconds, 900);

  await request(base(), owner.token, path, { method: "DELETE" });
  const conflict = await request(base(), owner.token, `${path}/snooze`, { method: "POST", body: { delaySeconds: 60 } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "invalid_reminder_state");
});

test("human snooze revives a fired one-shot; cancel after fire works", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const owner = await registerUser(base(), "owner@example.com");
  const { agent, token } = makeAgent(app, "owned", 1, owner.humanId);
  const reminderId = await seedReminder(base(), token);
  const path = `/api/agents/${agent.id}/reminders/${reminderId}`;

  const fired = fireReminder(app.db, app.hub, reminderId, { nowMs: Date.now() + 3_700_000 });
  assert.equal(fired.status, "fired");

  const snoozed = await request(base(), owner.token, `${path}/snooze`, { method: "POST", body: { delaySeconds: 600 } });
  assert.equal(snoozed.status, 200);
  assert.equal(snoozed.body.reminder.status, "scheduled");
  const log = await request(base(), owner.token, `${path}/log`);
  const event = log.body.events.find((item) => item.eventType === "snoozed");
  assert.equal(event.metadata.fromStatus, "fired");

  // fired 行也可直接 cancel（止损）。
  fireReminder(app.db, app.hub, reminderId, { nowMs: Date.now() + 4_400_000 });
  const canceled = await request(base(), owner.token, path, { method: "DELETE" });
  assert.equal(canceled.status, 200);
  assert.equal(canceled.body.reminder.status, "canceled");
});

test("cancel wins the race: scheduler re-check skips the canceled row", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const owner = await registerUser(base(), "owner@example.com");
  const { agent, token } = makeAgent(app, "owned", 1, owner.humanId);
  const reminderId = await seedReminder(base(), token);

  await request(base(), owner.token, `/api/agents/${agent.id}/reminders/${reminderId}`, { method: "DELETE" });
  const fired = fireReminder(app.db, app.hub, reminderId, { nowMs: Date.now() + 3_700_000 });
  assert.equal(fired, null);
});

// ---------------------------------------------------------------------------
// 列表过滤与 agent 链路回归
// ---------------------------------------------------------------------------

test("list filters by status and all; invalid status is 400", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const owner = await registerUser(base(), "owner@example.com");
  const { agent, token } = makeAgent(app, "owned", 1, owner.humanId);
  const reminderId = await seedReminder(base(), token);
  const path = `/api/agents/${agent.id}/reminders`;

  await request(base(), owner.token, `${path}/${reminderId}`, { method: "DELETE" });
  const scheduled = await request(base(), owner.token, path);
  assert.equal(scheduled.body.reminders.length, 0);
  const canceled = await request(base(), owner.token, `${path}?status=canceled`);
  assert.equal(canceled.body.reminders.length, 1);
  const all = await request(base(), owner.token, `${path}?all=true`);
  assert.equal(all.body.reminders.length, 1);
  const invalid = await request(base(), owner.token, `${path}?status=bogus`);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_status");
});

test("agent CLI cancel still records an agent actor (no regression)", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const owner = await registerUser(base(), "owner@example.com");
  const { agent, token } = makeAgent(app, "owned", 1, owner.humanId);
  const reminderId = await seedReminder(base(), token);

  const canceled = await request(base(), token, `/internal/agent-api/reminders/${reminderId}`, { method: "DELETE" });
  assert.equal(canceled.status, 200);
  const log = await request(base(), token, `/internal/agent-api/reminders/${reminderId}/log`);
  const event = log.body.events.find((item) => item.eventType === "canceled");
  assert.equal(event.actorType, "agent");
  assert.equal(event.actorId, agent.id);
  assert.equal(event.metadata, null);
});

// ---------------------------------------------------------------------------
// 一级聚合页 GET /api/reminders
// ---------------------------------------------------------------------------

test("aggregate lists own agents with names; strangers isolated; admin sees all", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const owner = await registerUser(base(), "owner@example.com");
  const stranger = await registerUser(base(), "stranger@example.com");
  const { agent: agentA, token: tokenA } = makeAgent(app, "alpha", 1, owner.humanId);
  const { agent: agentB, token: tokenB } = makeAgent(app, "beta", 2, owner.humanId);
  const { agent: agentC, token: tokenC } = makeAgent(app, "gamma", 3, stranger.humanId);
  await seedReminder(base(), tokenA);
  await seedReminder(base(), tokenB);
  await seedReminder(base(), tokenC);
  // 展示名优先于 handle（与 Web agentDisplayName 同口径）。
  app.db.prepare("UPDATE member SET display_name=? WHERE id=?").run("Alpha Display", agentA.id);

  const anonymous = await request(base(), null, "/api/reminders");
  assert.equal(anonymous.status, 401);

  const mine = await request(base(), owner.token, "/api/reminders?all=true");
  assert.equal(mine.status, 200);
  assert.equal(mine.body.reminders.length, 2);
  const byAgent = new Map(mine.body.reminders.map((r) => [r.ownerAgentId, r.agentName]));
  assert.equal(byAgent.get(agentA.id), "Alpha Display");
  assert.equal(byAgent.get(agentB.id), "beta");

  const theirs = await request(base(), stranger.token, "/api/reminders?all=true");
  assert.equal(theirs.body.reminders.length, 1);
  assert.equal(theirs.body.reminders[0].agentName, "gamma");

  const admin = adminToken(app);
  const everyone = await request(base(), admin, "/api/reminders?all=true");
  assert.equal(everyone.body.reminders.length, 3);
});

test("aggregate filters by agentId and status; invisible agentId is 404", async (t) => {
  const { app, ready, base } = startApp(t);
  await ready;
  const owner = await registerUser(base(), "owner@example.com");
  const stranger = await registerUser(base(), "stranger@example.com");
  const { agent: agentA, token: tokenA } = makeAgent(app, "alpha", 1, owner.humanId);
  const { agent: agentB, token: tokenB } = makeAgent(app, "beta", 2, owner.humanId);
  const { agent: agentC } = makeAgent(app, "gamma", 3, stranger.humanId);
  const reminderA = await seedReminder(base(), tokenA);
  await seedReminder(base(), tokenB);

  const filtered = await request(base(), owner.token, `/api/reminders?agentId=${agentA.id}`);
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.reminders.length, 1);
  assert.equal(filtered.body.reminders[0].reminderId, reminderA);

  const invisible = await request(base(), owner.token, `/api/reminders?agentId=${agentC.id}`);
  assert.equal(invisible.status, 404);
  assert.equal(invisible.body.code, "agent_not_found");
  const missing = await request(base(), owner.token, "/api/reminders?agentId=no-such-agent");
  assert.equal(missing.status, 404);

  await request(base(), owner.token, `/api/agents/${agentA.id}/reminders/${reminderA}`, { method: "DELETE" });
  const scheduled = await request(base(), owner.token, "/api/reminders");
  assert.equal(scheduled.body.reminders.length, 1);
  assert.equal(scheduled.body.reminders[0].ownerAgentId, agentB.id);
  const canceled = await request(base(), owner.token, "/api/reminders?status=canceled");
  assert.equal(canceled.body.reminders.length, 1);
  assert.equal(canceled.body.reminders[0].reminderId, reminderA);
  const invalid = await request(base(), owner.token, "/api/reminders?status=bogus");
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_status");
});