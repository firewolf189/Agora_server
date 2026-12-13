import test from "node:test";
import assert from "node:assert/strict";
import { adminToken } from "./authHelper.js";
import { createSession, registerUser } from "../src/auth.js";
import { createChannel } from "../src/channels.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { mintAgentToken, upsertMember } from "../src/members.js";
import { appendMessage } from "../src/messages.js";
import { computeMetrics } from "../src/metricsApi.js";

async function setup(t) {
  const app = createApp({ dbPath: ":memory:", activityBoardRefreshMs: 600_000, maxAgentHops: 8 });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;

  const member = registerUser(app.db, {
    email: "member@example.com", password: "password123", displayName: "协作成员",
  });
  const outsider = registerUser(app.db, {
    email: "outsider@example.com", password: "password123", displayName: "旁观成员",
  });
  const agentA = upsertMember(app.db, {
    kind: "agent", name: "human_a", displayName: "研发甲", credentialKey: mintAgentToken(21),
    creatorId: config.humanId,
  });
  const agentB = upsertMember(app.db, {
    kind: "agent", name: "human_b", displayName: "研发乙", credentialKey: mintAgentToken(22),
    creatorId: member.humanId,
  });
  const channel = createChannel(app.db, {
    kind: "public",
    name: "协作频道",
    ownerId: config.humanId,
    memberIds: [config.humanId, member.humanId, outsider.humanId, agentA.id, agentB.id],
  });
  return {
    app,
    base,
    channel,
    member, outsider, agentA, agentB,
    adminToken: adminToken(app),
    memberToken: createSession(app.db, member.accountId).token,
    outsiderToken: createSession(app.db, outsider.accountId).token,
  };
}

async function call(base, path, { method = "GET", body, token, agent } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...token ? { Authorization: `Bearer ${token}` } : {},
      ...agent ? { "X-Agent-Id": agent.id } : {},
    },
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function createAgentTask(base, agent, channel, title) {
  return call(base, "/internal/agent-api/tasks", {
    method: "POST", agent, body: { channel: channel.id, tasks: [{ title }] },
  });
}

test("human task board lists tasks, exposes details and projects task summaries onto messages", async (t) => {
  const { app, base, channel, member, memberToken, agentA } = await setup(t);
  const created = await createAgentTask(base, agentA, channel, "碰撞检测");
  assert.equal(created.status, 200);
  const task = created.body.tasks[0];

  const list = await call(base, `/api/channels/${channel.id}/tasks?status=all`, { token: memberToken });
  assert.equal(list.status, 200);
  assert.equal(list.body.tasks.length, 1);
  assert.equal(list.body.tasks[0].taskNumber, task.taskNumber);
  assert.equal(list.body.tasks[0].assigneeLeft, false);
  assert.equal(list.body.stats.total, 1);

  const detail = await call(base, `/api/channels/${channel.id}/tasks/${task.taskNumber}`, { token: memberToken });
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.events.map((event) => event.eventType), ["created"]);

  const messages = await call(base, `/api/channels/${channel.id}/messages?limit=50`, { token: memberToken });
  const anchor = messages.body.messages.find((message) => message.id === task.messageId);
  assert.ok(anchor, "task anchor message must be listed");
  assert.deepEqual(anchor.task, {
    taskNumber: task.taskNumber, status: "todo", title: "碰撞检测",
  });

  const source = appendMessage(app.db, {
    channelId: channel.id, senderId: member.humanId, senderType: "human", content: "把这条消息转成任务",
  }).message;
  const first = await call(base, `/api/channels/${channel.id}/tasks/from-message`, {
    method: "POST", token: memberToken, body: { messageId: source.id },
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.existing, false);
  assert.equal(first.body.task.title, "把这条消息转成任务");
  assert.match(first.body.task.description, /把这条消息转成任务/);
  assert.match(first.body.task.description, /来源消息：#协作频道:/);
  const second = await call(base, `/api/channels/${channel.id}/tasks/from-message`, {
    method: "POST", token: memberToken, body: { messageId: source.id },
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.existing, true);
  assert.equal(second.body.task.taskNumber, first.body.task.taskNumber);
});

test("task title keeps the first 40 characters without splitting emoji", async (t) => {
  const { app, base, channel, member, memberToken } = await setup(t);
  const source = appendMessage(app.db, {
    channelId: channel.id, senderId: member.humanId, senderType: "human", content: "😀".repeat(45),
  }).message;
  const response = await call(base, `/api/channels/${channel.id}/tasks/from-message`, {
    method: "POST", token: memberToken, body: { messageId: source.id },
  });
  assert.equal(response.status, 201);
  assert.equal(response.body.task.title, `${"😀".repeat(40)}…`);
});

test("status route rejects skipping acceptance and rewinding done (B-15)", async (t) => {
  const { base, channel, memberToken, adminToken: token, agentA } = await setup(t);
  const created = await createAgentTask(base, agentA, channel, "越级状态");
  const number = created.body.tasks[0].taskNumber;

  const jump = await call(base, `/api/channels/${channel.id}/tasks/${number}/status`, {
    method: "POST", token, body: { status: "done" },
  });
  assert.equal(jump.status, 409);
  assert.equal(jump.body.code, "invalid_task_transition");

  await call(base, `/api/channels/${channel.id}/tasks/${number}/claim`, { method: "POST", token: memberToken });
  await call(base, `/api/channels/${channel.id}/tasks/${number}/status`, {
    method: "POST", token: memberToken, body: { status: "in_review" },
  });
  const selfDone = await call(base, `/api/channels/${channel.id}/tasks/${number}/status`, {
    method: "POST", token: memberToken, body: { status: "done" },
  });
  assert.equal(selfDone.status, 409);
  assert.equal(selfDone.body.code, "invalid_task_transition");

  await call(base, `/api/channels/${channel.id}/tasks/${number}/review`, {
    method: "POST", token, body: { decision: "accept" },
  });
  const rewind = await call(base, `/api/channels/${channel.id}/tasks/${number}/status`, {
    method: "POST", token, body: { status: "in_progress" },
  });
  assert.equal(rewind.status, 409);
  assert.equal(rewind.body.code, "invalid_task_transition");
});

test("claiming a done task is rejected with 409 (B-15 claim guard)", async (t) => {
  const { base, channel, member, memberToken, outsiderToken, agentA } = await setup(t);
  const created = await createAgentTask(base, agentA, channel, "完成后不可认领");
  const number = created.body.tasks[0].taskNumber;
  await call(base, `/api/channels/${channel.id}/tasks/${number}/claim`, { method: "POST", token: memberToken });
  await call(base, `/api/channels/${channel.id}/tasks/${number}/status`, {
    method: "POST", token: memberToken, body: { status: "in_review" },
  });
  await call(base, `/api/channels/${channel.id}/tasks/${number}/review`, {
    method: "POST", token: outsiderToken, body: { decision: "accept" },
  });

  const humanClaim = await call(base, `/api/channels/${channel.id}/tasks/${number}/claim`, {
    method: "POST", token: memberToken,
  });
  assert.equal(humanClaim.status, 409);
  assert.equal(humanClaim.body.code, "invalid_task_transition");

  const agentClaim = await call(base, "/internal/agent-api/tasks/claim", {
    method: "POST", agent: agentA, body: { channel: channel.id, task_numbers: [number] },
  });
  assert.equal(agentClaim.status, 200);
  assert.equal(agentClaim.body.results[0].success, false);
  assert.equal(agentClaim.body.results[0].code, "invalid_task_transition");

  const detail = await call(base, `/api/channels/${channel.id}/tasks/${number}`, { token: memberToken });
  assert.equal(detail.body.task.status, "done");
  assert.equal(detail.body.task.claimedById, member.humanId);
});

test("deleting a task returns 200 and never broadcasts the deleted task (P0)", async (t) => {
  const { app, base, channel, member, memberToken, adminToken: token, agentA } = await setup(t);
  const changes = [];
  const onChanged = (payload) => changes.push(payload);
  app.hub.events.on("task.changed", onChanged);
  t.after(() => app.hub.events.off("task.changed", onChanged));

  const source = appendMessage(app.db, {
    channelId: channel.id, senderId: member.humanId, senderType: "human", content: "待删除任务来源",
  }).message;
  const created = await call(base, `/api/channels/${channel.id}/tasks/from-message`, {
    method: "POST", token: memberToken, body: { messageId: source.id },
  });
  const number = created.body.task.taskNumber;
  // 创建本身会广播一次 task.changed；删除后不应再出现该任务的新事件。
  const changesBeforeDelete = changes.length;
  const deleted = await call(base, `/api/channels/${channel.id}/tasks/${number}`, {
    method: "DELETE", token: memberToken,
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.ok, true);
  assert.equal(changes.slice(changesBeforeDelete).some((payload) => payload.taskNumber === number), false);
  const list = await call(base, `/api/channels/${channel.id}/tasks`, { token: memberToken });
  assert.equal(list.body.tasks.some((task) => task.taskNumber === number), false);

  // admin 可删任意状态（已验收的 done）。
  const doneCreated = await createAgentTask(base, agentA, channel, "已验收后删除");
  const doneNumber = doneCreated.body.tasks[0].taskNumber;
  await call(base, `/api/channels/${channel.id}/tasks/${doneNumber}/claim`, { method: "POST", token: memberToken });
  await call(base, `/api/channels/${channel.id}/tasks/${doneNumber}/status`, {
    method: "POST", token: memberToken, body: { status: "in_review" },
  });
  await call(base, `/api/channels/${channel.id}/tasks/${doneNumber}/review`, {
    method: "POST", token, body: { decision: "accept" },
  });
  const doneDeleted = await call(base, `/api/channels/${channel.id}/tasks/${doneNumber}`, {
    method: "DELETE", token,
  });
  assert.equal(doneDeleted.status, 200);
});

test("review follows R1-R4 and writes receipts plus task.changed signals", async (t) => {
  const { app, base, channel, memberToken, outsiderToken, adminToken: token, agentA, agentB } = await setup(t);
  const changes = [];
  const onChanged = (payload) => changes.push(payload);
  app.hub.events.on("task.changed", onChanged);
  t.after(() => app.hub.events.off("task.changed", onChanged));

  // R1：提交者不能验收自己（人类 claim 后提交）。
  const own = await createAgentTask(base, agentA, channel, "自验拦截");
  const ownNumber = own.body.tasks[0].taskNumber;
  await call(base, `/api/channels/${channel.id}/tasks/${ownNumber}/claim`, { method: "POST", token: memberToken });
  const submitted = await call(base, `/api/channels/${channel.id}/tasks/${ownNumber}/status`, {
    method: "POST", token: memberToken, body: { status: "in_review", comment: "移动逻辑完成" },
  });
  assert.equal(submitted.status, 200);
  const ownDetail = await call(base, `/api/channels/${channel.id}/tasks/${ownNumber}`, { token: memberToken });
  assert.ok(ownDetail.body.events.some((event) => event.eventType === "submitted"));
  const selfReview = await call(base, `/api/channels/${channel.id}/tasks/${ownNumber}/review`, {
    method: "POST", token: memberToken, body: { decision: "accept" },
  });
  assert.equal(selfReview.status, 403);
  assert.equal(selfReview.body.code, "self_review_forbidden");

  // R3：Agent 创建的任务，任一人类成员可验收；回执落在任务线程。
  const reviewed = await call(base, `/api/channels/${channel.id}/tasks/${ownNumber}/review`, {
    method: "POST", token: outsiderToken, body: { decision: "accept", comment: "通过" },
  });
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.body.task.status, "done");
  assert.ok(reviewed.body.receipt, "accept must append a thread receipt");
  assert.match(reviewed.body.receipt.content, /验收通过/);
  const accepted = app.db.prepare(
    "SELECT payload_json FROM task_event WHERE event_type='accepted' ORDER BY seq DESC LIMIT 1",
  ).get();
  assert.ok(accepted, "accepted event must be recorded");
  assert.equal(JSON.parse(accepted.payload_json).reviewerName, "旁观成员");
  assert.ok(changes.some((payload) => payload.channelId === channel.id
    && payload.taskNumber === ownNumber && payload.status === "done"));

  // 打回必须给理由；打回保留 claim 并 @ assignee。
  const rejectTask = await createAgentTask(base, agentA, channel, "打回验证");
  const rejectNumber = rejectTask.body.tasks[0].taskNumber;
  await call(base, "/internal/agent-api/tasks/claim", {
    method: "POST", agent: agentB, body: { channel: channel.id, task_numbers: [rejectNumber] },
  });
  await call(base, "/internal/agent-api/tasks/update-status", {
    method: "POST", agent: agentB,
    body: { channel: channel.id, task_number: rejectNumber, status: "in_review" },
  });
  const noReason = await call(base, `/api/channels/${channel.id}/tasks/${rejectNumber}/review`, {
    method: "POST", token: outsiderToken, body: { decision: "reject" },
  });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "review_reason_required");
  const rejected = await call(base, `/api/channels/${channel.id}/tasks/${rejectNumber}/review`, {
    method: "POST", token: outsiderToken, body: { decision: "reject", reason: "缺少边界用例" },
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.task.status, "in_progress");
  assert.equal(rejected.body.task.claimedById, agentB.id);
  assert.match(rejected.body.receipt.content, /缺少边界用例/);

  // R2：人类创建的任务只有创建者/owner/admin 可验收。
  const source = appendMessage(app.db, {
    channelId: channel.id, senderId: channel.owner_id, senderType: "human", content: "owner 创建的任务源",
  }).message;
  const ownerTask = await call(base, `/api/channels/${channel.id}/tasks/from-message`, {
    method: "POST", token, body: { messageId: source.id },
  });
  const ownerNumber = ownerTask.body.task.taskNumber;
  await call(base, `/api/channels/${channel.id}/tasks/${ownerNumber}/claim`, { method: "POST", token: memberToken });
  await call(base, `/api/channels/${channel.id}/tasks/${ownerNumber}/status`, {
    method: "POST", token: memberToken, body: { status: "in_review" },
  });
  const outsiderDenied = await call(base, `/api/channels/${channel.id}/tasks/${ownerNumber}/review`, {
    method: "POST", token: outsiderToken, body: { decision: "accept" },
  });
  assert.equal(outsiderDenied.status, 403);
  assert.equal(outsiderDenied.body.code, "review_forbidden");
  const ownerAccepted = await call(base, `/api/channels/${channel.id}/tasks/${ownerNumber}/review`, {
    method: "POST", token, body: { decision: "accept" },
  });
  assert.equal(ownerAccepted.status, 200);
});

test("assign is owner/admin only and done can only be reopened by a server admin", async (t) => {
  const { app, base, channel, memberToken, agentA } = await setup(t);
  const created = await createAgentTask(base, agentA, channel, "权限边界");
  const number = created.body.tasks[0].taskNumber;

  const denied = await call(base, `/api/channels/${channel.id}/tasks/${number}/assign`, {
    method: "POST", token: memberToken, body: { assignee: "@human_b" },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, "task_assign_forbidden");

  const token = adminToken(app);
  const assigned = await call(base, `/api/channels/${channel.id}/tasks/${number}/assign`, {
    method: "POST", token, body: { assignee: "@human_a" },
  });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.body.task.claimedById, agentA.id);

  const submitted = await call(base, "/internal/agent-api/tasks/update-status", {
    method: "POST", agent: agentA, body: { channel: channel.id, task_number: number, status: "in_review" },
  });
  assert.equal(submitted.status, 200);
  const accepted = await call(base, `/api/channels/${channel.id}/tasks/${number}/review`, {
    method: "POST", token, body: { decision: "accept" },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.task.status, "done");

  const memberReopen = await call(base, `/api/channels/${channel.id}/tasks/${number}/reopen`, {
    method: "POST", token: memberToken, body: { reason: "误验收" },
  });
  assert.equal(memberReopen.status, 403);
  assert.equal(memberReopen.body.code, "reopen_forbidden");

  const noReason = await call(base, `/api/channels/${channel.id}/tasks/${number}/reopen`, {
    method: "POST", token, body: {},
  });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "reopen_reason_required");

  const reopened = await call(base, `/api/channels/${channel.id}/tasks/${number}/reopen`, {
    method: "POST", token, body: { reason: "误验收" },
  });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.task.status, "in_progress");
  const detail = await call(base, `/api/channels/${channel.id}/tasks/${number}`, { token: adminToken(app) });
  assert.ok(detail.body.events.some((event) => event.eventType === "reopened"));

  const again = await call(base, `/api/channels/${channel.id}/tasks/${number}/review`, {
    method: "POST", token, body: { decision: "accept" },
  });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "invalid_task_transition");
});

test("metrics count task creation and first acceptance per task", async (t) => {
  const { app, base, channel, memberToken, outsiderToken, agentA } = await setup(t);
  const created = await createAgentTask(base, agentA, channel, "口径验证");
  const number = created.body.tasks[0].taskNumber;
  await call(base, `/api/channels/${channel.id}/tasks/${number}/claim`, { method: "POST", token: outsiderToken });
  await call(base, `/api/channels/${channel.id}/tasks/${number}/status`, {
    method: "POST", token: outsiderToken, body: { status: "in_review" },
  });
  await call(base, `/api/channels/${channel.id}/tasks/${number}/review`, {
    method: "POST", token: memberToken, body: { decision: "accept" },
  });
  const metrics = computeMetrics(app.db);
  assert.ok(metrics.tasks.created >= 1);
  assert.ok(metrics.tasks.accepted >= 1);

  const token = adminToken(app);
  await call(base, `/api/channels/${channel.id}/tasks/${number}/reopen`, {
    method: "POST", token, body: { reason: "口径复核" },
  });
  const after = computeMetrics(app.db);
  assert.equal(after.tasks.accepted, metrics.tasks.accepted - 1);
});

test("global /api/tasks aggregates across the caller's channels with reviewable flags", async (t) => {
  const { app, base, channel, member, memberToken, adminToken: token, agentA } = await setup(t);

  // 任务1：member 认领并提验收（人类创建者=agentA，member 是提交人 → member 不可审，admin 可审）
  const task1 = await createAgentTask(base, agentA, channel, "聚合-待验收");
  const n1 = task1.body.tasks[0].taskNumber;
  await call(base, `/api/channels/${channel.id}/tasks/${n1}/claim`, { method: "POST", token: memberToken });
  await call(base, `/api/channels/${channel.id}/tasks/${n1}/status`, {
    method: "POST", token: memberToken, body: { status: "in_review", comment: "做完了" },
  });
  // 任务2：保持 todo（无人认领）
  await createAgentTask(base, agentA, channel, "聚合-待认领");

  // member 视角：两个都在，待验收的 reviewable=false（自己是提交人）
  const forMember = await call(base, "/api/tasks", { token: memberToken });
  assert.equal(forMember.status, 200);
  assert.equal(forMember.body.tasks.length, 2);
  const mReview = forMember.body.tasks.find((task) => task.taskNumber === n1);
  assert.equal(mReview.status, "in_review");
  assert.equal(mReview.reviewable, false);
  assert.equal(mReview.mine, true);
  assert.equal(mReview.channelName, "协作频道");

  // admin 视角：reviewable=true 且排最前；stats.review=1
  const forAdmin = await call(base, "/api/tasks", { token });
  const aFirst = forAdmin.body.tasks[0];
  assert.equal(aFirst.taskNumber, n1);
  assert.equal(aFirst.reviewable, true);
  assert.equal(forAdmin.body.stats.review, 1);

  // 频道外用户：注册一个不在频道里的新用户，聚合应为空
  const stranger = registerUser(app.db, {
    email: "stranger@example.com", password: "password123", displayName: "陌生人",
  });
  const strangerToken = createSession(app.db, stranger.accountId).token;
  const forStranger = await call(base, "/api/tasks", { token: strangerToken });
  assert.equal(forStranger.status, 200);
  assert.equal(forStranger.body.tasks.length, 0);
});
