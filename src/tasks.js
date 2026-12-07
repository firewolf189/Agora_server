import { assertChannelMember, createThread, getChannelById, listChannelMembers, scopedMember } from "./channels.js";
import { now, withTransaction } from "./db.js";
import { formatTarget, uuid } from "./ids.js";
import { getMemberById } from "./members.js";
import { appendMessage, getMessageById } from "./messages.js";

export const TASK_STATUSES = ["todo", "in_progress", "in_review", "done", "closed"];
const OPEN_STATUSES = new Set(["todo", "in_progress", "in_review"]);

function taskError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  throw error;
}

function preview(content, limit = 80) {
  const text = String(content ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function actorFromMember(member) {
  return {
    id: member.id,
    type: member.kind === "agent" ? "agent" : "user",
    name: member.name,
    displayName: member.display_name || member.name,
  };
}

function actorName(db, id) {
  if (!id) return null;
  const member = getMemberById(db, id);
  return member ? member.name : null;
}

function actorDisplayName(db, id) {
  if (!id) return null;
  const member = getMemberById(db, id);
  return member ? member.display_name || member.name : null;
}

export function channelRef(db, channel, viewerId = null) {
  if (!channel) return null;
  if (channel.kind === "thread") return formatTarget(channel);
  if (channel.kind === "dm") {
    const members = listChannelMembers(db, channel.id);
    const peer = members.find((member) => member.id !== viewerId && member.kind === "human")
      || members.find((member) => member.id !== viewerId)
      || members[0];
    return peer ? `dm:@${peer.name}` : `#${channel.name}`;
  }
  return `#${channel.name}`;
}

export function taskThreadRef(db, task) {
  const channel = getChannelById(db, task.channel_id);
  if (!channel) return null;
  if (channel.kind === "thread") return channelRef(db, channel);
  return `${channelRef(db, channel)}:${String(task.message_id).slice(0, 8)}`;
}

const TASK_SELECT = "SELECT * FROM task WHERE deleted_at IS NULL";

export function getTaskByNumber(db, channelId, taskNumber) {
  return db.prepare(`${TASK_SELECT} AND channel_id=? AND task_number=?`).get(channelId, Number(taskNumber));
}

export function getTaskByMessage(db, messageId) {
  return db.prepare(`${TASK_SELECT} AND message_id=?`).get(messageId);
}

export function listChannelTasks(db, channelId, status = null) {
  const rows = db.prepare(`${TASK_SELECT} AND channel_id=? ORDER BY task_number`).all(channelId);
  return status && status !== "all" ? rows.filter((row) => row.status === status) : rows;
}

export function listClaimedTasks(db, memberId, status = null) {
  const rows = db.prepare(
    `${TASK_SELECT} AND claimed_by_id=? ORDER BY updated_at DESC, task_number`,
  ).all(memberId);
  if (!status || status === "all") return rows;
  if (status === "unfinished") return rows.filter((row) => OPEN_STATUSES.has(row.status));
  return rows.filter((row) => row.status === status);
}

export function taskEnvelope(db, task, { viewerId = null, channel = null } = {}) {
  const board = channel || getChannelById(db, task.channel_id);
  return {
    taskNumber: Number(task.task_number),
    status: task.status,
    title: task.title,
    description: task.description || null,
    revision: Number(task.revision),
    claimedById: task.claimed_by_id || null,
    claimedByType: task.claimed_by_type || null,
    claimedByName: actorName(db, task.claimed_by_id),
    claimedAt: task.claimed_at || null,
    createdById: task.created_by_id,
    createdByType: task.created_by_type,
    createdByName: actorName(db, task.created_by_id),
    messageId: task.message_id,
    channelRef: channelRef(db, board, viewerId),
    threadRef: taskThreadRef(db, task),
    isLegacy: Boolean(task.is_legacy),
    requiresResourceReceipt: Boolean(task.requires_resource_receipt),
    resourceReceipt: null,
    resourceReceiptRecordedAt: null,
    resourceTeardownOwnerAgentId: null,
    resourceExpiryFollowupId: null,
    createdAt: task.created_at,
    updatedAt: task.updated_at,
  };
}

export function createdTaskEnvelope(db, task, options = {}) {
  const envelope = taskEnvelope(db, task, options);
  return {
    taskNumber: envelope.taskNumber,
    messageId: envelope.messageId,
    title: envelope.title,
    status: envelope.status,
    claimedByType: envelope.claimedByType,
    claimedById: envelope.claimedById,
    claimedByName: envelope.claimedByName,
    claimedAt: envelope.claimedAt,
    requiresResourceReceipt: envelope.requiresResourceReceipt,
    channelRef: envelope.channelRef,
    threadRef: envelope.threadRef,
  };
}

export function taskCardProjection(task) {
  return {
    taskNumber: Number(task.task_number),
    title: task.title,
    description: task.description || null,
    revision: Number(task.revision),
  };
}

function appendEvent(db, task, eventType, actor, payload = {}) {
  const seq = Number(db.prepare(
    "SELECT COALESCE(MAX(seq),0)+1 AS seq FROM task_event WHERE task_id=?",
  ).get(task.id).seq);
  const id = uuid();
  const createdAt = now();
  db.prepare(
    `INSERT INTO task_event (id,task_id,seq,event_type,actor_id,actor_type,payload_json,created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    id, task.id, seq, eventType, actor?.id || null, actor?.type || "system",
    JSON.stringify(payload), createdAt,
  );
  return {
    id,
    seq,
    eventType,
    actorType: actor?.type || "system",
    actorName: actor?.displayName || actor?.name || null,
    payload,
    createdAt,
  };
}

export function taskHistory(db, task) {
  const events = db.prepare(
    "SELECT * FROM task_event WHERE task_id=? ORDER BY seq",
  ).all(task.id).map((row) => ({
    id: row.id,
    seq: Number(row.seq),
    eventType: row.event_type,
    actorType: row.actor_type,
    actorName: actorDisplayName(db, row.actor_id),
    payload: JSON.parse(row.payload_json || "{}"),
    createdAt: row.created_at,
  }));
  return { task: taskCardProjection(task), events };
}

function nextTaskNumber(db, channelId) {
  // Numbering must survive deletion, so it is derived from every row ever
  // created in the channel, including soft-deleted ones.
  return Number(db.prepare(
    "SELECT COALESCE(MAX(task_number),0)+1 AS number FROM task WHERE channel_id=?",
  ).get(channelId).number);
}

function ensureTaskThread(db, channel, message) {
  if (channel.kind === "thread") return channel;
  // Reuse the thread the message already belongs to (e.g. the summary copy an
  // @mention leaves in the parent channel); forking a new one here rewrites
  // thread_id and makes "N replies" open a different, often empty thread.
  if (message.thread_id) {
    const existing = getChannelById(db, message.thread_id);
    if (existing?.kind === "thread" && !existing.archived_at) return existing;
  }
  const rootMessageId = message.root_message_id || message.id;
  const thread = createThread(db, channel.id, rootMessageId, {
    shortId: String(rootMessageId).slice(0, 8),
  });
  db.prepare("UPDATE message SET thread_id=? WHERE id=?").run(thread.id, message.id);
  return thread;
}

function insertTask(db, { channel, message, title, description, actor, assignee, isLegacy = 0 }) {
  const timestamp = now();
  const id = uuid();
  const taskNumber = nextTaskNumber(db, channel.id);
  db.prepare(
    `INSERT INTO task
      (id,channel_id,message_id,task_number,title,description,status,
       created_by_id,created_by_type,claimed_by_id,claimed_by_type,claimed_at,
       revision,requires_resource_receipt,is_legacy,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id, channel.id, message.id, taskNumber, title, description || null,
    assignee ? "in_progress" : "todo",
    actor.id, actor.type,
    assignee?.id || null, assignee?.type || null, assignee ? timestamp : null,
    0, 0, isLegacy, timestamp, timestamp,
  );
  const task = getTaskByNumber(db, channel.id, taskNumber);
  appendEvent(db, task, "created", actor, {
    title,
    taskNumber,
    messageId: message.id,
    assignee: assignee ? `@${assignee.name}` : null,
  });
  return task;
}

export function createTaskFromMessage(db, { channel, message, actor, title = null, description = null }) {
  return withTransaction(db, () => {
    const existing = getTaskByMessage(db, message.id);
    if (existing) return { task: existing, created: false, thread: null };
    const anchorChannel = message.channel_kind === "thread"
      ? getChannelById(db, message.channel_id)
      : channel;
    const thread = ensureTaskThread(db, anchorChannel, message);
    const task = insertTask(db, {
      channel: anchorChannel,
      message,
      title: title || preview(message.content) || "(untitled task)",
      description,
      actor,
      assignee: null,
    });
    return { task, created: true, thread };
  });
}

export function createTask(db, { channel, actor, title, description = null, assignee = null }) {
  const cleanTitle = String(title ?? "").trim();
  if (!cleanTitle) taskError(400, "task_title_required", "task title is required");
  if (cleanTitle.length > 10_000) taskError(400, "task_title_too_long", "task title is too long");
  const cleanDescription = description == null ? null : String(description).slice(0, 50_000);
  let assigneeMember = null;
  if (assignee) {
    const handle = String(assignee).trim().replace(/^@+/, "");
    assigneeMember = scopedMember(db, handle, channel.owner_id ?? undefined);
    if (!assigneeMember) taskError(404, "assignee_not_found", `unknown assignee @${handle}`);
    assertChannelMember(db, channel.id, assigneeMember.id);
  }
  return withTransaction(db, () => {
    const taskNumber = nextTaskNumber(db, channel.id);
    const content = cleanDescription
      ? `[任务 #${taskNumber}] ${cleanTitle}\n\n${cleanDescription}`
      : `[任务 #${taskNumber}] ${cleanTitle}`;
    const { message } = appendMessage(db, {
      channelId: channel.id,
      senderId: actor.id,
      senderType: actor.type === "agent" ? "agent" : "human",
      content,
      threadId: channel.kind === "thread" ? channel.id : null,
      rootMessageId: channel.kind === "thread" ? channel.root_message_id : null,
    });
    const thread = ensureTaskThread(db, channel, message);
    const task = insertTask(db, {
      channel,
      message,
      title: cleanTitle,
      description: cleanDescription,
      actor,
      assignee: assigneeMember ? actorFromMember(assigneeMember) : null,
    });
    if (assigneeMember) {
      appendEvent(db, task, "assigned", actor, { assignee: `@${assigneeMember.name}` });
    }
    return { task, message, thread, assignee: assigneeMember };
  });
}

export function claimConflict(db, task, nowIso = now()) {
  return {
    kind: "claim_conflict",
    conflictScope: "implementation_execution",
    blockedActions: ["start_conflicting_execution"],
    unblockedActionExamples: [
      "read_only_investigation",
      "asking_the_current_assignee_for_a_redirect",
      "filing_request_reassign_in_the_task_thread",
    ],
    currentAssignee: task.claimed_by_id
      ? { type: task.claimed_by_type || "agent", name: actorName(db, task.claimed_by_id) }
      : null,
    taskStatus: task.status,
    observedAt: nowIso,
  };
}

export function claimTask(db, { task, actor }) {
  if (task.is_legacy) {
    return { success: false, reason: "legacy task is read-only", taskNumber: Number(task.task_number), messageId: task.message_id };
  }
  if (task.claimed_by_id && task.claimed_by_id !== actor.id) {
    return {
      success: false,
      reason: "already claimed",
      taskNumber: Number(task.task_number),
      messageId: task.message_id,
      conflict: claimConflict(db, task),
    };
  }
  if (task.claimed_by_id === actor.id) {
    return {
      success: true,
      reason: "already claimed by you",
      taskNumber: Number(task.task_number),
      messageId: task.message_id,
    };
  }
  if (task.status === "closed") {
    return {
      success: false,
      reason: "task is closed",
      taskNumber: Number(task.task_number),
      messageId: task.message_id,
    };
  }
  withTransaction(db, () => {
    const timestamp = now();
    const status = task.status === "todo" ? "in_progress" : task.status;
    db.prepare(
      `UPDATE task SET claimed_by_id=?,claimed_by_type=?,claimed_at=?,status=?,
       revision=revision+1,updated_at=? WHERE id=?`,
    ).run(actor.id, actor.type, timestamp, status, timestamp, task.id);
    appendEvent(db, task, "claimed", actor, { taskNumber: Number(task.task_number), status });
  });
  return { success: true, taskNumber: Number(task.task_number), messageId: task.message_id };
}

function requireTask(db, channelId, taskNumber) {
  const task = getTaskByNumber(db, channelId, taskNumber);
  if (!task) taskError(404, "task_not_found", `task #${taskNumber} does not exist in this channel`);
  return task;
}

export function unclaimTask(db, { channel, taskNumber, actor }) {
  const task = requireTask(db, channel.id, taskNumber);
  if (task.claimed_by_id !== actor.id) {
    taskError(409, "not_claimed_by_you", "only the current assignee can unclaim this task");
  }
  withTransaction(db, () => {
    const timestamp = now();
    const status = task.status === "in_progress" ? "todo" : task.status;
    db.prepare(
      `UPDATE task SET claimed_by_id=NULL,claimed_by_type=NULL,claimed_at=NULL,status=?,
       revision=revision+1,updated_at=? WHERE id=?`,
    ).run(status, timestamp, task.id);
    appendEvent(db, task, "unclaimed", actor, { taskNumber: Number(task.task_number) });
  });
  return { ok: true, taskNumber: Number(task.task_number) };
}

export function assignTask(db, { channel, taskNumber, assignee, expectedRevision = null, actor }) {
  const task = requireTask(db, channel.id, taskNumber);
  if (expectedRevision != null && Number(expectedRevision) !== Number(task.revision)) {
    taskError(409, "revision_conflict", `task revision is ${task.revision}, expected ${expectedRevision}`);
  }
  let member = null;
  if (assignee != null && String(assignee).trim()) {
    const handle = String(assignee).trim().replace(/^@+/, "");
    member = scopedMember(db, handle, channel.owner_id ?? undefined);
    if (!member) taskError(404, "assignee_not_found", `unknown assignee @${handle}`);
    assertChannelMember(db, channel.id, member.id);
  }
  const revision = withTransaction(db, () => {
    const timestamp = now();
    db.prepare(
      `UPDATE task SET claimed_by_id=?,claimed_by_type=?,claimed_at=?,
       revision=revision+1,updated_at=? WHERE id=?`,
    ).run(
      member?.id || null, member ? actorFromMember(member).type : null,
      member ? timestamp : null, timestamp, task.id,
    );
    appendEvent(db, task, member ? "assigned" : "unclaimed", actor, {
      taskNumber: Number(task.task_number),
      assignee: member ? `@${member.name}` : null,
    });
    return Number(getTaskByNumber(db, channel.id, taskNumber).revision);
  });
  return { ok: true, revision, assignee: member ? `@${member.name}` : null };
}

export function updateTaskStatus(db, { channel, taskNumber, status, actor }) {
  if (!TASK_STATUSES.includes(status)) {
    taskError(400, "invalid_task_status", `status must be one of ${TASK_STATUSES.join(", ")}`);
  }
  const task = requireTask(db, channel.id, taskNumber);
  if (task.is_legacy) taskError(409, "legacy_task_read_only", "legacy tasks are read-only");
  if (task.claimed_by_id && task.claimed_by_id !== actor.id && status !== "closed") {
    const conflict = claimConflict(db, task);
    const error = new Error("another actor holds the implementation lock for this task");
    error.statusCode = 409;
    error.code = "claim_conflict";
    error.conflict = conflict;
    throw error;
  }
  withTransaction(db, () => {
    const timestamp = now();
    const claiming = !task.claimed_by_id && status !== "todo" && status !== "closed";
    db.prepare(
      `UPDATE task SET status=?,claimed_by_id=COALESCE(claimed_by_id,?),
       claimed_by_type=COALESCE(claimed_by_type,?),claimed_at=COALESCE(claimed_at,?),
       revision=revision+1,updated_at=? WHERE id=?`,
    ).run(
      status,
      claiming ? actor.id : null,
      claiming ? actor.type : null,
      claiming ? timestamp : null,
      timestamp,
      task.id,
    );
    appendEvent(db, task, "status_changed", actor, {
      taskNumber: Number(task.task_number),
      from: task.status,
      to: status,
    });
  });
  return { ok: true, taskNumber: Number(task.task_number), status };
}

export function amendTask(db, { channel, taskNumber, title, description, actor }) {
  const task = requireTask(db, channel.id, taskNumber);
  if (title === undefined && description === undefined) {
    taskError(400, "task_amend_empty", "at least one of title or description is required");
  }
  const nextTitle = title === undefined ? task.title : String(title).trim();
  if (!nextTitle) taskError(400, "task_title_required", "task title must not be empty");
  const nextDescription = description === undefined
    ? task.description
    : (description == null ? null : String(description).slice(0, 50_000));
  return withTransaction(db, () => {
    const timestamp = now();
    db.prepare(
      "UPDATE task SET title=?,description=?,revision=revision+1,updated_at=? WHERE id=?",
    ).run(nextTitle, nextDescription, timestamp, task.id);
    const updated = getTaskByNumber(db, channel.id, taskNumber);
    const event = appendEvent(db, updated, "amended", actor, {
      taskNumber: Number(updated.task_number),
      title: nextTitle,
      description: nextDescription,
    });
    return { task: taskCardProjection(updated), event };
  });
}

export function deleteTask(db, { channel, taskNumber, actor }) {
  const task = requireTask(db, channel.id, taskNumber);
  if (task.created_by_id !== actor.id && task.claimed_by_id !== actor.id) {
    taskError(403, "task_delete_forbidden", "only the creator or the assignee can delete this task");
  }
  withTransaction(db, () => {
    const timestamp = now();
    appendEvent(db, task, "deleted", actor, { taskNumber: Number(task.task_number) });
    db.prepare("UPDATE task SET deleted_at=?,status='closed',updated_at=? WHERE id=?")
      .run(timestamp, timestamp, task.id);
  });
  return { ok: true, taskNumber: Number(task.task_number) };
}

export function resolveTaskMessage(db, agent, rawMessageId) {
  const message = getMessageById(db, String(rawMessageId || "").trim());
  if (!message) taskError(404, "message_not_found", "message does not exist");
  assertChannelMember(db, message.channel_id, agent.id);
  return message;
}