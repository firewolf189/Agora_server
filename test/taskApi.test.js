import test from "node:test";
import assert from "node:assert/strict";
import { addChannelMember, createChannel, resolveTarget } from "../src/channels.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { getMemberByName, mintAgentToken, upsertMember } from "../src/members.js";
import { appendHumanMessage, appendMessage, ensureThreadForMessage, getMessageById, toHumanMessage } from "../src/messages.js";

async function setup(t) {
  // Mirrors the deployed router.env: the assignment receipt is itself an agent
  // message, so it has to fit inside the same hop budget as the task anchors.
  const app = createApp({ dbPath: ":memory:", activityBoardRefreshMs: 600_000, maxAgentHops: 8 });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const owner = upsertMember(app.db, {
    kind: "agent", name: "fin_pd", displayName: "产品经理", credentialKey: mintAgentToken(11),
  });
  const worker = upsertMember(app.db, {
    kind: "agent", name: "fin_rd", displayName: "开发工程师", credentialKey: mintAgentToken(12),
  });
  const other = upsertMember(app.db, {
    kind: "agent", name: "fin_qa", displayName: "测试工程师", credentialKey: mintAgentToken(13),
  });
  const channel = createChannel(app.db, {
    kind: "public",
    name: "坦克大战",
    memberIds: [config.humanId, owner.id, worker.id, other.id],
  });
  return { app, base, owner, worker, other, channel };
}

async function call(base, path, { method = "GET", body, agent } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...agent ? { "X-Agent-Id": agent.id } : {},
    },
    ...body !== undefined ? { body: JSON.stringify(body) } : {},
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function createTasks(base, agent, channel, tasks, extra = {}) {
  return call(base, "/internal/agent-api/tasks", {
    method: "POST",
    agent,
    body: { channel: `#${channel}`, tasks, ...extra },
  });
}

test("task routes are reachable instead of 404 and require an agent credential", async (t) => {
  const { base, channel, owner } = await setup(t);
  const anonymous = await call(base, `/internal/agent-api/tasks?channel=%23${channel.name}`);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.body.code, "unauthenticated");

  const created = await createTasks(base, owner, channel.name, [{ title: "坦克碰撞检测", description: "矩形相交" }]);
  assert.equal(created.status, 200);
  assert.equal(created.body.tasks.length, 1);
  const task = created.body.tasks[0];
  assert.equal(task.taskNumber, 1);
  assert.equal(task.status, "todo");
  assert.equal(task.title, "坦克碰撞检测");
  assert.equal(task.channelRef, "#坦克大战");
  assert.equal(task.claimedById, null);
  assert.equal(task.requiresResourceReceipt, false);
  // The CLI addresses a task thread as #channel:<first 8 of the anchor message>.
  assert.equal(task.threadRef, `#坦克大战:${task.messageId.slice(0, 8)}`);
});

test("a task thread is addressable by the anchor message short id the CLI uses", async (t) => {
  const { app, base, channel, owner } = await setup(t);
  const created = await createTasks(base, owner, channel.name, [{ title: "线程寻址" }]);
  const task = created.body.tasks[0];
  const thread = resolveTarget(app.db, task.threadRef, { senderId: owner.id });
  assert.ok(thread, "threadRef must resolve back to a real channel");
  assert.equal(thread.kind, "thread");
  assert.equal(thread.short_id, task.messageId.slice(0, 8));
  assert.equal(thread.root_message_id, task.messageId);
  const anchor = app.db.prepare("SELECT thread_id FROM message WHERE id=?").get(task.messageId);
  assert.equal(anchor.thread_id, thread.id);

  // A second task in the same channel gets its own thread and the next number.
  const second = await createTasks(base, owner, channel.name, [{ title: "第二个任务" }]);
  assert.equal(second.body.tasks[0].taskNumber, 2);
  assert.notEqual(second.body.tasks[0].threadRef, task.threadRef);
});

test("creating with an assignee starts the task and posts a receipt into the channel", async (t) => {
  const { app, base, channel, owner, worker } = await setup(t);
  const created = await createTasks(base, owner, channel.name, [
    { title: "实现移动" }, { title: "实现开火" },
  ], { assignee: "@fin_rd" });
  assert.equal(created.status, 200);
  assert.deepEqual(created.body.tasks.map((task) => task.status), ["in_progress", "in_progress"]);
  assert.deepEqual(created.body.tasks.map((task) => task.claimedById), [worker.id, worker.id]);
  const receipt = created.body.assignmentReceipt;
  assert.equal(receipt.assignee, "@fin_rd");
  assert.equal(receipt.state, "assigned");
  assert.ok(receipt.content.includes("@开发工程师 已被指派 2 个任务"));
  assert.ok(receipt.content.includes("#1 实现移动"));
  assert.ok(receipt.content.includes("#2 实现开火"));
  const stored = app.db.prepare("SELECT * FROM message WHERE id=?").get(receipt.messageId);
  assert.equal(stored.channel_id, channel.id);
  assert.deepEqual(JSON.parse(stored.mentions_json), [worker.id]);
  assert.ok(app.db.prepare(
    "SELECT 1 FROM delivery WHERE message_id=? AND agent_id=?",
  ).get(receipt.messageId, worker.id));

  const badAssignee = await createTasks(base, owner, channel.name, [{ title: "x" }], { assignee: "fin_rd" });
  assert.equal(badAssignee.status, 400);
  assert.equal(badAssignee.body.code, "invalid_assignee");
  const unknown = await createTasks(base, owner, channel.name, [{ title: "x" }], { assignee: "@nobody" });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, "assignee_not_found");
});

test("claiming is exclusive and a conflict carries the evidence the CLI renders", async (t) => {
  const { base, channel, owner, worker, other } = await setup(t);
  await createTasks(base, owner, channel.name, [{ title: "验收坦克" }]);

  const mine = await call(base, "/internal/agent-api/tasks/claim", {
    method: "POST", agent: worker, body: { channel: "#坦克大战", task_numbers: [1] },
  });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.results[0].success, true);
  assert.equal(mine.body.results[0].taskNumber, 1);

  const again = await call(base, "/internal/agent-api/tasks/claim", {
    method: "POST", agent: worker, body: { channel: "#坦克大战", task_numbers: [1] },
  });
  assert.equal(again.body.results[0].success, true);
  assert.equal(again.body.results[0].reason, "already claimed by you");

  const conflict = await call(base, "/internal/agent-api/tasks/claim", {
    method: "POST", agent: other, body: { channel: "#坦克大战", task_numbers: [1] },
  });
  assert.equal(conflict.status, 200);
  const result = conflict.body.results[0];
  assert.equal(result.success, false);
  assert.equal(result.reason, "already claimed");
  assert.equal(result.conflict.kind, "claim_conflict");
  assert.equal(result.conflict.conflictScope, "implementation_execution");
  assert.deepEqual(result.conflict.blockedActions, ["start_conflicting_execution"]);
  assert.ok(result.conflict.unblockedActionExamples.includes("read_only_investigation"));
  assert.deepEqual(result.conflict.currentAssignee, { type: "agent", name: "fin_rd" });
  assert.equal(result.conflict.taskStatus, "in_progress");
  assert.ok(Number.isFinite(Date.parse(result.conflict.observedAt)));

  const listed = await call(base, "/internal/agent-api/tasks?channel=%23坦克大战", { agent: other });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.scope, "channel");
  assert.equal(listed.body.tasks[0].claimedByName, "fin_rd");
  assert.equal(listed.body.tasks[0].claimedByDisplayName, "开发工程师");
  assert.equal(listed.body.tasks[0].revision, 1);
  assert.deepEqual(listed.body.pagination, { mode: "complete", truncated: false });
});

test("converting an @mention summary keeps its thread instead of forking an empty one", async (t) => {
  const { app, base, channel, worker } = await setup(t);
  const { thread, summary } = appendHumanMessage(app.db, {
    channel,
    senderId: config.humanId,
    senderType: "human",
    content: "@fin_rd 请核对一下",
    mentionIds: [worker.id],
  });
  appendMessage(app.db, {
    channelId: thread.id,
    senderId: worker.id,
    senderType: "agent",
    content: "收到，正在核对",
  });
  const converted = await call(base, "/internal/agent-api/tasks/convert", {
    method: "POST", agent: worker, body: { channel: `#${channel.name}`, message_id: summary.id },
  });
  assert.equal(converted.status, 200);
  assert.equal(converted.body.task.messageId, summary.id);
  const stored = app.db.prepare("SELECT * FROM message WHERE id=?").get(summary.id);
  assert.equal(stored.thread_id, thread.id);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM channel WHERE kind='thread'").get().n, 1);
  assert.equal(ensureThreadForMessage(app.db, getMessageById(app.db, summary.id)).thread.id, thread.id);
  assert.equal(toHumanMessage(app.db, getMessageById(app.db, summary.id)).replyCount, 1);
});

test("claiming by message id converts an ordinary message into a task exactly once", async (t) => {
  const { app, base, channel, owner, worker } = await setup(t);
  const { message } = appendMessage(app.db, {
    channelId: channel.id, senderId: config.humanId, senderType: "human", content: "请顺手修一下履带动画",
  });
  const claimed = await call(base, "/internal/agent-api/tasks/claim", {
    method: "POST", agent: worker, body: { channel: "#坦克大战", message_ids: [message.id] },
  });
  assert.equal(claimed.status, 200);
  assert.equal(claimed.body.results[0].success, true);
  const converted = await call(base, "/internal/agent-api/tasks/convert", {
    method: "POST", agent: owner, body: { channel: "#坦克大战", message_id: message.id },
  });
  assert.equal(converted.status, 200);
  assert.equal(converted.body.task.messageId, message.id);
  assert.equal(converted.body.task.taskNumber, claimed.body.results[0].taskNumber);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM task").get().n, 1);
  assert.equal(converted.body.task.title, "请顺手修一下履带动画");

  const missing = await call(base, "/internal/agent-api/tasks/claim", {
    method: "POST", agent: worker, body: { channel: "#坦克大战" },
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "task_reference_required");
});

test("unclaim, assign and status changes enforce ownership and optimistic revisions", async (t) => {
  const { base, channel, owner, worker, other } = await setup(t);
  await createTasks(base, owner, channel.name, [{ title: "状态机" }]);
  await call(base, "/internal/agent-api/tasks/claim", {
    method: "POST", agent: worker, body: { channel: "#坦克大战", task_numbers: [1] },
  });

  const notMine = await call(base, "/internal/agent-api/tasks/unclaim", {
    method: "POST", agent: other, body: { channel: "#坦克大战", task_number: 1 },
  });
  assert.equal(notMine.status, 409);
  assert.equal(notMine.body.code, "not_claimed_by_you");

  const blocked = await call(base, "/internal/agent-api/tasks/update-status", {
    method: "POST", agent: other, body: { channel: "#坦克大战", task_number: 1, status: "in_review" },
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, "claim_conflict");
  assert.equal(blocked.body.conflict.currentAssignee.name, "fin_rd");

  const stale = await call(base, "/internal/agent-api/tasks/assign", {
    method: "POST",
    agent: owner,
    body: { channel: "#坦克大战", task_number: 1, assignee: "@fin_qa", expected_revision: 0 },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "revision_conflict");

  const assigned = await call(base, "/internal/agent-api/tasks/assign", {
    method: "POST",
    agent: owner,
    body: { channel: "#坦克大战", task_number: 1, assignee: "@fin_qa", expected_revision: 1 },
  });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.body.assignee, "@fin_qa");
  assert.equal(assigned.body.revision, 2);

  const review = await call(base, "/internal/agent-api/tasks/update-status", {
    method: "POST", agent: other, body: { channel: "#坦克大战", task_number: 1, status: "in_review" },
  });
  assert.equal(review.status, 200);
  assert.equal(review.body.status, "in_review");

  const invalid = await call(base, "/internal/agent-api/tasks/update-status", {
    method: "POST", agent: other, body: { channel: "#坦克大战", task_number: 1, status: "finished" },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, "invalid_task_status");

  const released = await call(base, "/internal/agent-api/tasks/unclaim", {
    method: "POST", agent: other, body: { channel: "#坦克大战", task_number: 1 },
  });
  assert.equal(released.status, 200);
  const after = await call(base, "/internal/agent-api/tasks?channel=%23坦克大战", { agent: worker });
  assert.equal(after.body.tasks[0].claimedById, null);
  assert.equal(after.body.tasks[0].status, "in_review");
});

test("an unclaimed task is claimed implicitly by the first status change", async (t) => {
  const { base, channel, owner, worker } = await setup(t);
  await createTasks(base, owner, channel.name, [{ title: "隐式认领" }]);
  const moved = await call(base, "/internal/agent-api/tasks/update-status", {
    method: "POST", agent: worker, body: { channel: "#坦克大战", task_number: 1, status: "in_progress" },
  });
  assert.equal(moved.status, 200);
  const listed = await call(base, "/internal/agent-api/tasks?mine=true", { agent: worker });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.scope, "mine");
  assert.equal(listed.body.tasks.length, 1);
  assert.equal(listed.body.tasks[0].claimedById, worker.id);
  assert.equal(listed.body.coverage.status, "incomplete");
  assert.deepEqual(listed.body.coverage.visibleChannelTypes, ["channel", "private", "joint", "dm"]);
  assert.equal(listed.body.coverage.includesArchived, false);
  assert.equal(listed.body.pagination.truncated, false);

  const done = await call(base, "/internal/agent-api/tasks/update-status", {
    method: "POST", agent: worker, body: { channel: "#坦克大战", task_number: 1, status: "done" },
  });
  assert.equal(done.status, 200);
  const unfinished = await call(base, "/internal/agent-api/tasks?mine=true", { agent: worker });
  assert.equal(unfinished.body.tasks.length, 0);
  const all = await call(base, "/internal/agent-api/tasks?mine=true&status=all", { agent: worker });
  assert.equal(all.body.tasks.length, 1);
  assert.equal(all.body.tasks[0].status, "done");
});

test("amend and history keep a complete, attributable audit trail", async (t) => {
  const { base, channel, owner, worker } = await setup(t);
  await createTasks(base, owner, channel.name, [{ title: "原标题", description: "原描述" }]);
  await call(base, "/internal/agent-api/tasks/claim", {
    method: "POST", agent: worker, body: { channel: "#坦克大战", task_numbers: [1] },
  });
  const amended = await call(base, "/internal/agent-api/tasks/amend", {
    method: "POST",
    agent: owner,
    body: { channel: "#坦克大战", task_number: 1, title: "新标题", description: null },
  });
  assert.equal(amended.status, 200);
  assert.equal(amended.body.task.title, "新标题");
  assert.equal(amended.body.task.description, null);
  assert.equal(amended.body.task.revision, 2);
  assert.equal(amended.body.event.eventType, "amended");

  const empty = await call(base, "/internal/agent-api/tasks/amend", {
    method: "POST", agent: owner, body: { channel: "#坦克大战", task_number: 1 },
  });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.code, "task_amend_empty");

  const history = await call(base, "/internal/agent-api/tasks/history?channel=%23坦克大战&task_number=1", {
    agent: worker,
  });
  assert.equal(history.status, 200);
  assert.equal(history.body.task.title, "新标题");
  assert.deepEqual(history.body.events.map((event) => event.eventType), ["created", "claimed", "amended"]);
  assert.deepEqual(history.body.events.map((event) => event.seq), [1, 2, 3]);
  assert.equal(history.body.events[0].actorName, "产品经理");
  assert.equal(history.body.events[1].actorName, "开发工程师");
  assert.equal(history.body.events[1].payload.status, "in_progress");
});

test("deleting is soft, restricted, and never reuses a task number", async (t) => {
  const { app, base, channel, owner, worker } = await setup(t);
  // 外部人类的 Agent：既不是创建者，也不属于频道 owner 的域。
  const outsiderHuman = upsertMember(app.db, { kind: "human", name: "outsider", displayName: "外部用户" });
  const outsiderAgent = upsertMember(app.db, {
    kind: "agent", name: "fin_ext", displayName: "外部工程师", creatorId: outsiderHuman.id,
  });
  const outsiderAgent2 = upsertMember(app.db, {
    kind: "agent", name: "fin_ext2", displayName: "外部测试", creatorId: outsiderHuman.id,
  });
  addChannelMember(app.db, channel.id, outsiderHuman.id);
  addChannelMember(app.db, channel.id, outsiderAgent.id);
  addChannelMember(app.db, channel.id, outsiderAgent2.id);
  await createTasks(base, owner, channel.name, [{ title: "一号" }, { title: "二号" }]);
  // 外部成员按名字解析频道会落在 owner 作用域外，这里按频道 ID 访问。
  const claimed = await call(base, "/internal/agent-api/tasks/claim", {
    method: "POST", agent: outsiderAgent, body: { channel: channel.id, task_numbers: [1] },
  });
  assert.equal(claimed.status, 200);

  // 收紧了：assignee 不再能删任务（TD 兼容回归四条之一）。
  const assignee = await call(base, "/internal/agent-api/tasks/delete", {
    method: "POST", agent: outsiderAgent, body: { channel: channel.id, task_number: 1 },
  });
  assert.equal(assignee.status, 403);
  assert.equal(assignee.body.code, "task_delete_forbidden");

  const forbidden = await call(base, "/internal/agent-api/tasks/delete", {
    method: "POST", agent: outsiderAgent2, body: { channel: channel.id, task_number: 1 },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, "task_delete_forbidden");

  // 频道 owner 域的 Agent（其创建者即 owner）可删任意任务。
  const deleted = await call(base, "/internal/agent-api/tasks/delete", {
    method: "POST", agent: owner, body: { channel: "#坦克大战", task_number: 1 },
  });
  assert.equal(deleted.status, 200);
  const listed = await call(base, "/internal/agent-api/tasks?channel=%23坦克大战&status=all", { agent: worker });
  assert.deepEqual(listed.body.tasks.map((task) => task.taskNumber), [2]);
  const row = app.db.prepare("SELECT deleted_at,status FROM task WHERE task_number=1").get();
  assert.ok(row.deleted_at);
  assert.equal(row.status, "closed");

  const next = await createTasks(base, owner, channel.name, [{ title: "三号" }]);
  assert.equal(next.body.tasks[0].taskNumber, 3);
  const gone = await call(base, "/internal/agent-api/tasks/history?channel=%23坦克大战&task_number=1", {
    agent: owner,
  });
  assert.equal(gone.status, 404);
});

test("resource receipts are refused rather than silently pretended", async (t) => {
  const { base, channel, owner } = await setup(t);
  const created = await createTasks(base, owner, channel.name, [{ title: "临时资源", creates_resource: true }]);
  assert.equal(created.status, 400);
  assert.equal(created.body.code, "resource_receipt_unsupported");
  const receipt = await call(base, "/internal/agent-api/tasks/resource-receipt", {
    method: "POST", agent: owner, body: { channel: "#坦克大战", task_number: 1 },
  });
  assert.equal(receipt.status, 400);
  assert.equal(receipt.body.code, "resource_receipt_unsupported");
});

test("scope, membership and unknown references are rejected with stable codes", async (t) => {
  const { app, base, channel, owner, worker } = await setup(t);
  const both = await call(base, "/internal/agent-api/tasks?channel=%23坦克大战&mine=true", { agent: owner });
  assert.equal(both.status, 400);
  assert.equal(both.body.code, "invalid_task_scope");
  const neither = await call(base, "/internal/agent-api/tasks", { agent: owner });
  assert.equal(neither.status, 400);
  assert.equal(neither.body.code, "invalid_task_scope");

  const outsider = upsertMember(app.db, {
    kind: "agent", name: "outsider", credentialKey: mintAgentToken(14),
  });
  const denied = await call(base, "/internal/agent-api/tasks?channel=%23坦克大战", { agent: outsider });
  assert.equal(denied.status, 403);

  const missingChannel = await call(base, "/internal/agent-api/tasks?channel=%23不存在", { agent: owner });
  assert.equal(missingChannel.status, 404);
  assert.equal(missingChannel.body.code, "channel_not_found");

  const missingTask = await call(base, "/internal/agent-api/tasks/claim", {
    method: "POST", agent: worker, body: { channel: "#坦克大战", task_numbers: [99] },
  });
  assert.equal(missingTask.status, 404);
  assert.equal(missingTask.body.code, "task_not_found");

  const emptyTitle = await createTasks(base, owner, channel.name, [{ title: "  " }]);
  assert.equal(emptyTitle.status, 400);
  assert.equal(emptyTitle.body.code, "task_title_required");

  // Adding the outsider later makes the same scope readable.
  addChannelMember(app.db, channel.id, outsider.id);
  const allowed = await call(base, "/internal/agent-api/tasks?channel=%23坦克大战", { agent: outsider });
  assert.equal(allowed.status, 200);
  assert.equal(getMemberByName(app.db, "outsider").id, outsider.id);
});