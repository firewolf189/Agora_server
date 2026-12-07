import os from "node:os";
import {
  accessibleAttachment,
  attachmentView,
  validateMessageAttachments,
} from "./attachments.js";
import { config } from "./config.js";
import {
  assertChannelMember,
  getChannelById,
  listChannelMembers,
  listChannels,
  resolveTarget,
} from "./channels.js";
import { getComputerById } from "./computers.js";
import { now } from "./db.js";
import { json, parseJson } from "./http.js";
import { callerAgent, listMembers } from "./members.js";
import {
  appendMessage,
  getMessageById,
  listMessages,
  searchMessages,
  toAgentEnvelope,
  toSearchResult,
} from "./messages.js";
import {
  ackReminderItem,
  cancelReminder,
  createReminder,
  listReminderEvents,
  listReminders,
  parseReminderItemId,
  snoozeReminder,
  updateReminder,
} from "./reminders.js";

function targetFor(db, agent, rawTarget) {
  return resolveTarget(db, rawTarget || "#ALL", { senderId: agent.id });
}

function messageSpec(db, channel, agent, body) {
  if (body.awaitHuman !== undefined && typeof body.awaitHuman !== "boolean") {
    badRequest("invalid_await_human", "awaitHuman must be a boolean");
  }
  let threadId = channel.kind === "thread" ? channel.id : null;
  let rootMessageId = channel.kind === "thread" ? channel.root_message_id : null;
  if (body.replyToMessageId != null) {
    if (typeof body.replyToMessageId !== "string" || !body.replyToMessageId.trim()) {
      badRequest("invalid_reply_context", "replyToMessageId must be a non-empty string");
    }
    const replied = visibleMessage(db, agent, body.replyToMessageId.trim());
    if (!replied) badRequest("reply_message_not_found", "The replied message is not visible to this agent");
    const thread = replied.channel_kind === "thread"
      ? getChannelById(db, replied.channel_id)
      : replied.thread_id ? getChannelById(db, replied.thread_id) : null;
    if (!thread || thread.kind !== "thread") {
      badRequest("reply_thread_required", "The replied message does not belong to a task thread");
    }
    if (channel.id !== thread.id && channel.id !== thread.parent_channel_id) {
      badRequest("reply_context_target_mismatch", "The reply target must be the task thread or its parent channel");
    }
    assertChannelMember(db, thread.id, agent.id);
    threadId = thread.id;
    rootMessageId = thread.root_message_id;
  }
  const attachmentIds = validateMessageAttachments(db, {
    uploaderAgentId: agent.id,
    channelId: channel.id,
    threadId,
    rootMessageId,
    attachmentIds: body.attachmentIds,
  });
  return {
    channelId: channel.id,
    senderId: agent.id,
    senderType: "agent",
    content: String(body.content ?? ""),
    threadId,
    rootMessageId,
    attachmentIds,
    idempotencyKey: body.idempotencyKey || null,
    // Explicit "a human decision is required" declaration. Only this flag
    // gates routing; a plain @human mention stays a non-blocking FYI.
    awaitHuman: body.awaitHuman === true,
  };
}

function badRequest(code, message) {
  const error = new Error(message);
  error.statusCode = 400;
  error.code = code;
  throw error;
}

function reactionEmoji(body) {
  const emoji = typeof body?.emoji === "string" ? body.emoji.trim() : "";
  if (!emoji || emoji.length > 16 || /\s/.test(emoji)) {
    badRequest("invalid_emoji", "A single reaction emoji is required");
  }
  return emoji;
}

function visibleMessage(db, agent, msgId) {
  const message = getMessageById(db, msgId);
  if (!message) return null;
  assertChannelMember(db, message.channel_id, agent.id);
  return message;
}

function activityCounts(body) {
  if (body?.schema !== "raft-agent-activity-ingest.v1" || !Array.isArray(body.events)) {
    badRequest("invalid_activity", "schema and an events array are required");
  }
  if (body.events.some((event) => !event || typeof event !== "object" || Array.isArray(event))) {
    badRequest("invalid_activity_event", "activity events must be objects");
  }
  const dropped = body.dropped ?? 0;
  if (!Number.isInteger(dropped) || dropped < 0) {
    badRequest("invalid_activity_dropped", "dropped must be a non-negative integer");
  }
  return { accepted: body.events.length, dropped };
}

export function createAgentApi({ db, hub, fanout, attachmentStorage }) {
  return async function handleAgentApi(req, res, url, rawBody) {
    const prefix = "/internal/agent-api";
    if (!url.pathname.startsWith(`${prefix}/`)) return false;
    const path = url.pathname.slice(prefix.length);
    const agent = callerAgent(req, db);
    if (!agent) {
      json(res, 401, { code: "unauthenticated", message: "unknown agent credential" });
      return true;
    }

    if (path === "/upload" && req.method === "POST") {
      const received = await attachmentStorage.receive(req);
      try {
        const channel = getChannelById(db, received.fields.channelId);
        if (!channel) {
          json(res, 404, { code: "channel_not_found", message: "Channel not found" });
          return true;
        }
        assertChannelMember(db, channel.id, agent.id);
        const attachment = await attachmentStorage.create(received.file, {
          db, uploaderAgentId: agent.id, channelId: channel.id,
        });
        json(res, 201, attachmentView(attachment));
      } finally {
        await attachmentStorage.discard(received.file);
      }
      return true;
    }

    if (path === "/attachment-upload-capabilities" && req.method === "GET") {
      json(res, 200, {
        directUploadEnabled: false,
        directUploadThresholdBytes: null,
        maxBytes: attachmentStorage.maxBytes,
        sessionExpiresInSeconds: null,
      });
      return true;
    }

    const attachmentMatch = path.match(/^\/attachments\/([^/]+)$/);
    if (attachmentMatch && req.method === "GET") {
      const attachment = accessibleAttachment(db, decodeURIComponent(attachmentMatch[1]), agent.id);
      if (!attachment) {
        json(res, 404, { code: "attachment_not_found", message: "Attachment is unavailable." });
        return true;
      }
      await attachmentStorage.serve(res, attachment);
      return true;
    }

    if (path === "/events" && req.method === "GET") {
      json(res, 200, hub.drainEvents(agent));
      return true;
    }

    if (path === "/history" && req.method === "GET") {
      const channel = targetFor(db, agent, url.searchParams.get("channel"));
      if (!channel) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      assertChannelMember(db, channel.id, agent.id);
      const page = listMessages(db, channel.id, {
        before: url.searchParams.get("before"),
        after: url.searchParams.get("after"),
        around: url.searchParams.get("around"),
        limit: url.searchParams.get("limit"),
      });
      const read = db.prepare(
        "SELECT last_read_seq FROM member_read WHERE member_id=? AND channel_id=?",
      ).get(agent.id, channel.id);
      // Asking for a page and receiving it is consumption: settle exactly the
      // deliveries whose messages came back, nothing else.
      hub.consumeRead?.(agent.id, page.messages.map((message) => message.id));
      json(res, 200, {
        ...page,
        messages: page.messages.map((message) => toAgentEnvelope(db, message, agent.id)),
        last_read_seq: read ? Number(read.last_read_seq) : null,
      });
      return true;
    }

    if (path === "/send" && req.method === "POST") {
      const body = parseJson(rawBody);
      const channel = targetFor(db, agent, body.target);
      if (!channel) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      assertChannelMember(db, channel.id, agent.id);
      const { message, duplicate } = appendMessage(db, messageSpec(db, channel, agent, body));
      let deliveries = [];
      if (!duplicate) {
        hub.noteSend(agent.id);
        deliveries = await fanout(message);
        // Replying in the channel is the receipt for everything delivered there
        // before this message.
        hub.consumeResponded?.(agent.id, channel.id, message.created_at);
      }
      json(res, 200, {
        ok: true,
        state: "sent",
        messageId: message.id,
        messageSeq: Number(message.seq),
        awaitHuman: Boolean(message.await_human),
        routeState: deliveries.decision?.state || null,
      });
      return true;
    }

    if (path === "/channel-members" && req.method === "GET") {
      const rawTarget = url.searchParams.get("channel")?.trim();
      if (!rawTarget) badRequest("channel_required", "channel is required");
      const channel = targetFor(db, agent, rawTarget);
      if (!channel) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      assertChannelMember(db, channel.id, agent.id);
      const members = listChannelMembers(db, channel.id);
      json(res, 200, {
        channel: {
          ref: rawTarget,
          type: channel.kind === "public" ? "channel" : channel.kind,
        },
        agents: members.filter((member) => member.kind === "agent").map((member) => ({
          name: member.name,
          displayName: member.display_name || member.name,
          description: member.description || null,
          status: member.status || "inactive",
        })),
        humans: members.filter((member) => member.kind === "human").map((member) => ({
          name: member.name,
          description: member.display_name || null,
          role: member.channel_role || member.role || "member",
        })),
      });
      return true;
    }

    const messageRoute = path.match(/^\/messages\/([^/]+)\/(resolve|reactions)$/);
    if (messageRoute && (
      (messageRoute[2] === "resolve" && req.method === "GET")
      || (messageRoute[2] === "reactions" && (req.method === "POST" || req.method === "DELETE"))
    )) {
      const message = visibleMessage(db, agent, decodeURIComponent(messageRoute[1]));
      if (!message) {
        json(res, 404, { code: "message_not_found" });
        return true;
      }
      if (messageRoute[2] === "resolve") {
        json(res, 200, { message: toAgentEnvelope(db, message, agent.id) });
        return true;
      }
      const emoji = reactionEmoji(parseJson(rawBody));
      if (req.method === "POST") {
        db.prepare(
          `INSERT INTO reaction (message_id,member_id,reaction,created_at) VALUES (?,?,?,?)
           ON CONFLICT(message_id,member_id,reaction) DO NOTHING`,
        ).run(message.id, agent.id, emoji, now());
      } else {
        db.prepare("DELETE FROM reaction WHERE message_id=? AND member_id=? AND reaction=?")
          .run(message.id, agent.id, emoji);
      }
      json(res, 200, toAgentEnvelope(db, message, agent.id));
      return true;
    }

    if (path === "/inbox" && req.method === "GET") {
      json(res, 200, hub.peekInbox(agent));
      return true;
    }

    if (path === "/inbox/ack" && req.method === "POST") {
      const body = parseJson(rawBody);
      const itemId = typeof body?.itemId === "string" ? body.itemId.trim() : "";
      if (!itemId || Object.keys(body).some((key) => key !== "itemId")) {
        badRequest("invalid_inbox_ack", "itemId is the only supported field");
      }
      // reminder app 项：幂等落 reminder_ack，返回真实剩余数；
      // 其他 itemId 维持现状（无 app 源可结算）。
      if (parseReminderItemId(itemId)) {
        json(res, 200, ackReminderItem(db, agent, itemId));
        return true;
      }
      json(res, 200, { ok: true, itemId, remaining_app_items: 0 });
      return true;
    }

    if (path === "/reminders" && req.method === "POST") {
      json(res, 201, createReminder(db, agent, parseJson(rawBody)));
      return true;
    }

    if (path === "/reminders" && req.method === "GET") {
      json(res, 200, {
        reminders: listReminders(db, agent, {
          status: url.searchParams.get("status"),
          all: ["true", "1"].includes(url.searchParams.get("all")),
        }),
      });
      return true;
    }

    const reminderLogMatch = path.match(/^\/reminders\/([^/]+)\/log$/);
    if (reminderLogMatch && req.method === "GET") {
      json(res, 200, {
        events: listReminderEvents(db, agent, decodeURIComponent(reminderLogMatch[1])),
      });
      return true;
    }

    const reminderSnoozeMatch = path.match(/^\/reminders\/([^/]+)\/snooze$/);
    if (reminderSnoozeMatch && req.method === "POST") {
      const body = parseJson(rawBody);
      json(res, 200, snoozeReminder(db, agent, decodeURIComponent(reminderSnoozeMatch[1]), body?.delaySeconds));
      return true;
    }

    const reminderMatch = path.match(/^\/reminders\/([^/]+)$/);
    if (reminderMatch && req.method === "DELETE") {
      json(res, 200, cancelReminder(db, agent, decodeURIComponent(reminderMatch[1])));
      return true;
    }
    if (reminderMatch && req.method === "PATCH") {
      json(res, 200, updateReminder(db, agent, decodeURIComponent(reminderMatch[1]), parseJson(rawBody)));
      return true;
    }

    if (path === "/runtime-version" && req.method === "GET") {
      json(res, 200, {
        daemonVersion: process.env.DAEMON_VERSION || "self-hosted-0.1.0",
        computerVersion: null,
        observation: "live_daemon_process",
      });
      return true;
    }

    if (path === "/wake-hints" && req.method === "GET") {
      json(res, 200, hub.peekWakeHints(agent, {
        since: url.searchParams.get("since") || undefined,
        limit: url.searchParams.get("limit") || undefined,
      }));
      return true;
    }

    if (path === "/activity" && req.method === "POST") {
      const counts = activityCounts(parseJson(rawBody));
      json(res, 200, {
        ok: true,
        acceptedCount: counts.accepted,
        rejectedCount: 0,
        droppedCount: counts.dropped,
      });
      return true;
    }

    if (path === "/search" && req.method === "GET") {
      const rawChannel = url.searchParams.get("channel");
      let channelId = null;
      if (rawChannel) {
        const channel = targetFor(db, agent, rawChannel);
        if (!channel) {
          json(res, 404, { code: "channel_not_found" });
          return true;
        }
        assertChannelMember(db, channel.id, agent.id);
        channelId = channel.id;
      }
      const page = searchMessages(db, url.searchParams.get("q"), {
        memberId: agent.id,
        channelId,
        sender: url.searchParams.get("sender"),
        senderId: url.searchParams.get("senderId"),
        before: url.searchParams.get("before"),
        after: url.searchParams.get("after"),
        limit: url.searchParams.get("limit"),
        offset: url.searchParams.get("offset"),
      });
      json(res, 200, {
        results: page.rows.map((row) => toSearchResult(db, row)),
        hasMore: page.hasMore,
      });
      return true;
    }

    if (path === "/resolve-channel" && req.method === "POST") {
      const body = parseJson(rawBody);
      const channel = targetFor(db, agent, body.target);
      if (!channel) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      assertChannelMember(db, channel.id, agent.id);
      json(res, 200, { channelId: channel.id });
      return true;
    }

    if (path === "/server" && req.method === "GET") {
      const computer = getComputerById(db, agent.computer_id);
      const isLocalComputer = !computer || computer.id === config.machineId;
      const channels = listChannels(db, { memberId: agent.id }).map((channel) => ({
        id: channel.id,
        name: channel.name,
        description: channel.description || null,
        joined: true,
      }));
      json(res, 200, {
        runtimeContext: {
          agentId: agent.id,
          runtime: agent.runtime,
          model: agent.model,
          serverId: config.serverId,
          machineId: agent.computer_id || config.machineId,
          machineName: computer?.name || os.hostname(),
          machineHostname: computer?.hostname || (isLocalComputer ? os.hostname() : null),
          machineOs: computer?.os || (isLocalComputer ? `${os.platform()} ${os.arch()}` : null),
          daemonVersion: computer?.daemon_version || null,
          workspacePath: agent.workspace_path,
        },
        serverRole: "owner",
        serverCapabilities: {},
        channels,
        agents: listMembers(db, "agent", agent.creator_id).map((member) => ({
          name: member.name,
          displayName: member.display_name || member.name,
          description: member.description || null,
          status: member.status || "inactive",
          role: member.role || "member",
        })),
        humans: listMembers(db, "human", agent.creator_id).map((member) => ({
          name: member.name,
          role: member.role || "member",
        })),
      });
      return true;
    }

    if (path === "/mcp/tools" && req.method === "GET") {
      json(res, 200, { catalogVersion: 1, tools: [] });
      return true;
    }

    json(res, 404, { code: "not_found", path: url.pathname });
    return true;
  };
}
