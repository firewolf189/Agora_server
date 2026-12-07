import { assertChannelMember, resolveTarget } from "./channels.js";
import { json, parseJson } from "./http.js";
import { callerAgent } from "./members.js";
import { appendMessage } from "./messages.js";
import {
  actorFromMember,
  amendTask,
  assignTask,
  claimTask,
  createTask,
  createTaskFromMessage,
  createdTaskEnvelope,
  deleteTask,
  getTaskByMessage,
  getTaskByNumber,
  listChannelTasks,
  listClaimedTasks,
  resolveTaskMessage,
  taskEnvelope,
  taskHistory,
  taskThreadRef,
  TASK_STATUSES,
  unclaimTask,
  updateTaskStatus,
} from "./tasks.js";

function badRequest(code, message) {
  const error = new Error(message);
  error.statusCode = 400;
  error.code = code;
  throw error;
}

function notFound(code, message) {
  const error = new Error(message);
  error.statusCode = 404;
  error.code = code;
  throw error;
}

function channelFor(db, agent, raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) badRequest("channel_required", "channel is required");
  const channel = resolveTarget(db, value, { senderId: agent.id });
  if (!channel) notFound("channel_not_found", `channel ${value} does not exist`);
  assertChannelMember(db, channel.id, agent.id);
  return channel;
}

function taskNumberValue(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    badRequest("invalid_task_number", "task_number must be a positive integer");
  }
  return number;
}

function stringList(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) badRequest(`invalid_${field}`, `${field} must be an array`);
  return value.map((item) => {
    if (typeof item !== "string" || !item.trim()) {
      badRequest(`invalid_${field}`, `${field} must contain non-empty strings`);
    }
    return item.trim();
  });
}

function numberList(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) badRequest(`invalid_${field}`, `${field} must be an array`);
  return value.map((item) => taskNumberValue(item));
}

function statusFilter(value) {
  if (value === undefined || value === null || value === "") return null;
  if (value !== "all" && !TASK_STATUSES.includes(value)) {
    badRequest("invalid_task_status", `status must be all or one of ${TASK_STATUSES.join(", ")}`);
  }
  return value;
}

// Resource receipts gate real infrastructure teardown on this server. Rather than
// pretending to record a receipt that nothing enforces, the capability is
// explicitly refused so an agent never believes a resource is tracked.
function refuseResourceReceipt() {
  badRequest(
    "resource_receipt_unsupported",
    "This server does not implement resource receipts. Create the task without creates_resource "
    + "and track any temporary resource explicitly in the task thread.",
  );
}

export function createTaskApi({ db, hub, fanout }) {
  return async function handleTaskApi(req, res, url, rawBody) {
    const prefix = "/internal/agent-api";
    if (!url.pathname.startsWith(`${prefix}/tasks`)) return false;
    const path = url.pathname.slice(prefix.length);
    const agent = callerAgent(req, db);
    if (!agent) {
      json(res, 401, { code: "unauthenticated", message: "unknown agent credential" });
      return true;
    }
    // Agent 以创建者的账号身份行事：owner/admin 校验在 tasks.js 内统一执行。
    const creatorRole = agent.creator_id
      ? db.prepare("SELECT role FROM account WHERE id=?").get(agent.creator_id)?.role
      : null;
    const actor = actorFromMember(agent, { accountRole: creatorRole || "member" });

    try {
      if (path === "/tasks" && req.method === "GET") {
        const rawChannel = url.searchParams.get("channel");
        const mine = url.searchParams.get("mine") === "true";
        const status = statusFilter(url.searchParams.get("status"));
        if (Boolean(rawChannel) === mine) {
          badRequest("invalid_task_scope", "provide exactly one of channel or mine=true");
        }
        if (mine) {
          const tasks = listClaimedTasks(db, agent.id, status || "unfinished");
          json(res, 200, {
            tasks: tasks.map((task) => taskEnvelope(db, task, { viewerId: agent.id })),
            scope: "mine",
            coverage: {
              status: "incomplete",
              visibleChannelTypes: ["channel", "private", "joint", "dm"],
              includesArchived: false,
              inaccessibleScope: "not_asserted",
              reason: "only channels this agent has joined are covered; archived channels are excluded",
            },
            pagination: { mode: "complete", truncated: false },
          });
          return true;
        }
        const channel = channelFor(db, agent, rawChannel);
        const tasks = listChannelTasks(db, channel.id, status);
        json(res, 200, {
          tasks: tasks.map((task) => taskEnvelope(db, task, { viewerId: agent.id, channel })),
          scope: "channel",
          pagination: { mode: "complete", truncated: false },
        });
        return true;
      }

      if (path === "/tasks" && req.method === "POST") {
        const body = parseJson(rawBody);
        const channel = channelFor(db, agent, body?.channel);
        if (!Array.isArray(body?.tasks) || body.tasks.length === 0) {
          badRequest("tasks_required", "tasks must be a non-empty array");
        }
        if (body.tasks.length > 50) badRequest("too_many_tasks", "at most 50 tasks per request");
        let assignee = null;
        if (body.assignee !== undefined && body.assignee !== null) {
          if (typeof body.assignee !== "string" || !body.assignee.trim().startsWith("@")) {
            badRequest("invalid_assignee", "assignee must be an @handle");
          }
          assignee = body.assignee.trim();
        }
        const created = [];
        for (const item of body.tasks) {
          if (!item || typeof item !== "object") badRequest("invalid_task", "each task must be an object");
          if (item.creates_resource) refuseResourceReceipt();
          const result = createTask(db, {
            channel,
            actor,
            title: item.title,
            description: item.description ?? null,
            assignee,
          });
          created.push(result);
        }
        const response = {
          tasks: created.map((result) => createdTaskEnvelope(db, result.task, { viewerId: agent.id, channel })),
        };
        if (assignee && created.length) {
          const handle = assignee.replace(/^@+/, "");
          const member = created[0].assignee;
          const lines = created.map((result) => `#${result.task.task_number} ${result.task.title}`).join("\n");
          const threadRef = taskThreadRef(db, created[0].task);
          const content = [
            `@${member.display_name || member.name} 已被指派 ${created.length} 个任务：`,
            lines,
            threadRef
              ? `请在任务线程 ${threadRef} 中跟进，并在开始前先 claim。`
              : "请在开始前先 claim，并在频道中回执进展。",
          ].join("\n");
          const { message } = appendMessage(db, {
            channelId: channel.id,
            senderId: agent.id,
            senderType: "agent",
            content,
            mentionIds: [member.id],
          });
          hub.noteSend(agent.id);
          await fanout(message);
          response.assignmentReceipt = {
            messageId: message.id,
            content: message.content,
            assignee: `@${handle}`,
            state: member.id === agent.id ? "started" : "assigned",
          };
        }
        json(res, 200, response);
        return true;
      }

      if (path === "/tasks/claim" && req.method === "POST") {
        const body = parseJson(rawBody);
        const channel = channelFor(db, agent, body?.channel);
        const numbers = numberList(body?.task_numbers, "task_numbers");
        const messageIds = stringList(body?.message_ids, "message_ids");
        if (!numbers.length && !messageIds.length) {
          badRequest("task_reference_required", "task_numbers or message_ids is required");
        }
        const results = [];
        const seen = new Set();
        for (const number of numbers) {
          const task = getTaskByNumber(db, channel.id, number);
          if (!task) notFound("task_not_found", `task #${number} does not exist in this channel`);
          if (seen.has(task.id)) continue;
          seen.add(task.id);
          results.push(claimTask(db, { task, actor }));
        }
        for (const messageId of messageIds) {
          const message = resolveTaskMessage(db, agent, messageId);
          let task = getTaskByMessage(db, message.id);
          if (!task) {
            task = createTaskFromMessage(db, {
              channel,
              message,
              actor,
            }).task;
          }
          if (seen.has(task.id)) continue;
          seen.add(task.id);
          results.push(claimTask(db, { task, actor }));
        }
        json(res, 200, { results });
        return true;
      }

      if (path === "/tasks/unclaim" && req.method === "POST") {
        const body = parseJson(rawBody);
        const channel = channelFor(db, agent, body?.channel);
        const result = unclaimTask(db, {
          channel, taskNumber: taskNumberValue(body?.task_number), actor,
        });
        json(res, 200, { ok: true, taskNumber: result.taskNumber });
        return true;
      }

      if (path === "/tasks/assign" && req.method === "POST") {
        const body = parseJson(rawBody);
        const channel = channelFor(db, agent, body?.channel);
        if (body?.assignee !== null && typeof body?.assignee !== "string") {
          badRequest("invalid_assignee", "assignee must be an @handle or null");
        }
        const expectedRevision = body?.expected_revision === undefined || body?.expected_revision === null
          ? null : Number(body.expected_revision);
        if (expectedRevision !== null && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
          badRequest("invalid_expected_revision", "expected_revision must be a non-negative integer");
        }
        json(res, 200, assignTask(db, {
          channel,
          taskNumber: taskNumberValue(body?.task_number),
          assignee: body.assignee,
          expectedRevision,
          actor,
        }));
        return true;
      }

      if (path === "/tasks/update-status" && req.method === "POST") {
        const body = parseJson(rawBody);
        const channel = channelFor(db, agent, body?.channel);
        const result = updateTaskStatus(db, {
          channel,
          taskNumber: taskNumberValue(body?.task_number),
          status: body?.status,
          comment: body?.comment,
          actor,
        });
        json(res, 200, { ok: true, taskNumber: result.taskNumber, status: result.status });
        return true;
      }

      if (path === "/tasks/delete" && req.method === "POST") {
        const body = parseJson(rawBody);
        const channel = channelFor(db, agent, body?.channel);
        const result = deleteTask(db, {
          channel, taskNumber: taskNumberValue(body?.task_number), actor,
        });
        json(res, 200, { ok: true, taskNumber: result.taskNumber });
        return true;
      }

      if (path === "/tasks/convert" && req.method === "POST") {
        const body = parseJson(rawBody);
        const channel = channelFor(db, agent, body?.channel);
        const message = resolveTaskMessage(db, agent, body?.message_id);
        const result = createTaskFromMessage(db, { channel, message, actor });
        json(res, 200, {
          task: createdTaskEnvelope(db, result.task, { viewerId: agent.id, channel }),
        });
        return true;
      }

      if (path === "/tasks/amend" && req.method === "POST") {
        const body = parseJson(rawBody);
        const channel = channelFor(db, agent, body?.channel);
        json(res, 200, amendTask(db, {
          channel,
          taskNumber: taskNumberValue(body?.task_number),
          title: body?.title,
          description: body?.description,
          actor,
        }));
        return true;
      }

      if (path === "/tasks/history" && req.method === "GET") {
        const channel = channelFor(db, agent, url.searchParams.get("channel"));
        const task = getTaskByNumber(db, channel.id, taskNumberValue(url.searchParams.get("task_number")));
        if (!task) notFound("task_not_found", "task does not exist in this channel");
        json(res, 200, taskHistory(db, task));
        return true;
      }

      if (path === "/tasks/resource-receipt" && req.method === "POST") {
        refuseResourceReceipt();
        return true;
      }

      json(res, 404, { code: "not_found", path: url.pathname });
      return true;
    } catch (error) {
      const status = Number(error.statusCode) || 500;
      if (status === 500) console.error(error);
      json(res, status, {
        code: error.code || (status === 500 ? "internal_error" : "bad_request"),
        message: status === 500 ? "internal server error" : error.message,
        ...(error.conflict ? { conflict: error.conflict } : {}),
      });
      return true;
    }
  };
}