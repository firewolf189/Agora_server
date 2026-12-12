import { linkMessageAttachments, listMessageAttachments } from "./attachments.js";
import { createThread, getChannelById, listChannelMembers } from "./channels.js";
import { nextChannelSeq, now, withTransaction } from "./db.js";
import { formatTarget, uuid } from "./ids.js";
import { mentionIdsFromMessage, normalizeMentions, parseMentions } from "./mentions.js";

const MESSAGE_SELECT = `
  SELECT m.*,
         s.name AS sender_name, s.display_name AS sender_display_name,
         s.kind AS sender_kind, s.runtime AS sender_runtime, s.model AS sender_model,
         s.avatar_url AS sender_avatar_url,
         c.kind AS channel_kind, c.name AS db_channel_name, c.short_id,
         c.parent_channel_id, c.root_message_id AS channel_root_message_id,
         c.archived_at AS channel_archived_at,
         p.name AS parent_name, p.kind AS parent_kind, p.archived_at AS parent_archived_at
  FROM message m
  JOIN member s ON s.id = m.sender_id
  JOIN channel c ON c.id = m.channel_id
  LEFT JOIN channel p ON p.id = c.parent_channel_id
`;

export function getMessageById(db, id) {
  const exact = db.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).get(id);
  if (exact) return exact;
  if (String(id).length < 6) return null;
  return db.prepare(`${MESSAGE_SELECT} WHERE m.id LIKE ? LIMIT 2`).all(`${id}%`)[0] || null;
}

export function getMessageByIdempotencyKey(db, key) {
  if (!key) return null;
  return db.prepare(`${MESSAGE_SELECT} WHERE m.idempotency_key = ?`).get(key);
}

export function appendMessage(db, spec) {
  if (spec.idempotencyKey) {
    const existing = getMessageByIdempotencyKey(db, spec.idempotencyKey);
    if (existing) return { message: existing, duplicate: true };
  }
  const id = spec.id || uuid();
  try {
    const message = withTransaction(db, () => {
      const channel = getChannelById(db, spec.channelId);
      if (!channel) throw new Error("channel not found");
      let content = String(spec.content ?? "");
      let mentionIds = spec.mentionIds;
      // 人类的 @ 也写入 mentions_json（此前只存 Agent id），未读「@我」
      // 需要精确匹配被提及的人；结构化 id 在服务端解析时仅作用于 Agent，
      // 因此附加人类 id 不影响既有投递与路由语义。
      let humanMentionIds = [];
      if (channel.kind !== "dm") {
        const normalized = normalizeMentions(
          content,
          listChannelMembers(db, spec.channelId),
          spec.mentionIds,
        );
        content = normalized.content;
        mentionIds = normalized.mentionIds;
        humanMentionIds = normalized.mention.humanIds;
      }
      const storedMentionIds = [...new Set([...(mentionIds || []), ...humanMentionIds])];
      const seq = nextChannelSeq(db, spec.channelId);
      db.prepare(
        `INSERT INTO message
          (id,channel_id,seq,sender_id,sender_type,content,thread_id,root_message_id,
           client_random_id,idempotency_key,mentions_json,await_human,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        id,
        spec.channelId,
        seq,
        spec.senderId,
        spec.senderType,
        content,
        spec.threadId || null,
        spec.rootMessageId || null,
        spec.clientRandomId || null,
        spec.idempotencyKey || null,
        Array.isArray(spec.mentionIds) || storedMentionIds.length > 0
          ? JSON.stringify(storedMentionIds)
          : null,
        spec.awaitHuman ? 1 : 0,
        spec.createdAt || now(),
      );
      linkMessageAttachments(db, id, spec.attachmentIds || []);
      return getMessageById(db, id);
    });
    return { message, duplicate: false };
  } catch (error) {
    if (spec.idempotencyKey) {
      const existing = getMessageByIdempotencyKey(db, spec.idempotencyKey);
      if (existing) return { message: existing, duplicate: true };
    }
    throw error;
  }
}

export function ensureThreadForMessage(db, message) {
  if (message.channel_kind === "thread") throw new Error("thread replies cannot create nested threads");
  return withTransaction(db, () => {
    const current = getMessageById(db, message.id);
    const rootMessageId = current.root_message_id || current.id;
    const thread = current.thread_id
      ? getChannelById(db, current.thread_id)
      : createThread(db, current.channel_id, rootMessageId);
    if (!thread || thread.kind !== "thread") throw new Error("thread not found");
    db.prepare("UPDATE message SET thread_id=? WHERE id=?").run(thread.id, current.id);
    return { thread, rootMessage: getMessageById(db, current.id) };
  });
}

export function appendHumanMessage(db, spec) {
  if (spec.channel.kind === "dm") {
    const result = appendMessage(db, { ...spec, channelId: spec.channel.id });
    return { ...result, thread: null, summary: null };
  }
  if (spec.channel.kind === "thread") {
    const result = appendMessage(db, {
      ...spec,
      channelId: spec.channel.id,
      threadId: spec.channel.id,
      rootMessageId: spec.channel.root_message_id,
    });
    return { ...result, thread: spec.channel, summary: null };
  }

  const members = listChannelMembers(db, spec.channel.id);
  const mention = parseMentions(spec.content, members, spec.mentionIds);
  if (!mention.all && mention.ids.length === 0) {
    const result = appendMessage(db, { ...spec, channelId: spec.channel.id });
    return { ...result, thread: null, summary: null };
  }

  return withTransaction(db, () => {
    const existing = getMessageByIdempotencyKey(db, spec.idempotencyKey);
    if (existing) return { message: existing, duplicate: true, thread: null, summary: null };
    const rootId = spec.id || uuid();
    const thread = createThread(db, spec.channel.id, rootId);
    const root = appendMessage(db, {
      ...spec,
      id: rootId,
      channelId: thread.id,
      threadId: thread.id,
      rootMessageId: rootId,
      mentionIds: mention.ids,
    });
    const summary = appendMessage(db, {
      channelId: spec.channel.id,
      senderId: spec.senderId,
      senderType: "human",
      content: spec.content,
      threadId: thread.id,
      rootMessageId: rootId,
      mentionIds: mention.ids,
      createdAt: root.message.created_at,
    });
    return { ...root, thread, summary: summary.message };
  });
}

function boundedLimit(value) {
  return Math.max(1, Math.min(200, Number(value) || 50));
}

export function listMessages(db, channelId, options = {}) {
  const limit = boundedLimit(options.limit);
  const before = Number(options.before) || null;
  const after = Number(options.after) || null;
  const around = Number(options.around) || null;
  let rows;
  if (around) {
    const half = Math.max(1, Math.floor(limit / 2));
    const older = db.prepare(
      `${MESSAGE_SELECT} WHERE m.channel_id=? AND m.seq<? ORDER BY m.seq DESC LIMIT ?`,
    ).all(channelId, around, half).reverse();
    const currentAndNewer = db.prepare(
      `${MESSAGE_SELECT} WHERE m.channel_id=? AND m.seq>=? ORDER BY m.seq ASC LIMIT ?`,
    ).all(channelId, around, limit - older.length);
    rows = [...older, ...currentAndNewer];
  } else if (before) {
    rows = db.prepare(
      `${MESSAGE_SELECT} WHERE m.channel_id=? AND m.seq<? ORDER BY m.seq DESC LIMIT ?`,
    ).all(channelId, before, limit).reverse();
  } else if (after) {
    rows = db.prepare(
      `${MESSAGE_SELECT} WHERE m.channel_id=? AND m.seq>? ORDER BY m.seq ASC LIMIT ?`,
    ).all(channelId, after, limit);
  } else {
    rows = db.prepare(
      `${MESSAGE_SELECT} WHERE m.channel_id=? ORDER BY m.seq DESC LIMIT ?`,
    ).all(channelId, limit).reverse();
  }
  const firstSeq = rows[0]?.seq || null;
  const lastSeq = rows.at(-1)?.seq || null;
  const hasOlder = firstSeq ? Boolean(db.prepare(
    "SELECT 1 AS yes FROM message WHERE channel_id=? AND seq<? LIMIT 1",
  ).get(channelId, firstSeq)) : false;
  const hasNewer = lastSeq ? Boolean(db.prepare(
    "SELECT 1 AS yes FROM message WHERE channel_id=? AND seq>? LIMIT 1",
  ).get(channelId, lastSeq)) : false;
  return {
    messages: rows,
    has_more: hasOlder || hasNewer,
    has_older: hasOlder,
    has_newer: hasNewer,
  };
}

function contractChannelType(kind) {
  if (kind === "thread") return "thread";
  if (kind === "dm") return "dm";
  return "channel";
}

export function toEnvelope(row, db = null) {
  const isThread = row.channel_kind === "thread";
  const envelope = {
    seq: Number(row.seq),
    id: row.id,
    message_id: row.id,
    timestamp: row.created_at,
    createdAt: row.created_at,
    senderType: row.sender_type,
    sender_type: row.sender_type,
    senderName: row.sender_display_name || row.sender_name,
    sender_name: row.sender_name,
    senderDescription: row.sender_display_name || null,
    sender_description: row.sender_display_name || null,
    senderAvatarUrl: row.sender_avatar_url || null,
    channel_type: contractChannelType(row.channel_kind),
    channel_name: isThread ? row.short_id : row.db_channel_name,
    content: row.content,
    mentionIds: mentionIdsFromMessage(row) || [],
    awaitHuman: Boolean(row.await_human),
    attachments: db ? listMessageAttachments(db, row.id) : [],
    threadId: row.thread_id || (isThread ? row.channel_id : null),
    replyCount: 0,
  };
  if (isThread) {
    envelope.parent_channel_type = contractChannelType(row.parent_kind);
    envelope.parent_channel_name = row.parent_name;
  }
  return envelope;
}

export function toHistoryMessage(row, db = null) {
  return toEnvelope(row, db);
}

export function toAgentEnvelope(db, row, agentId) {
  const envelope = toEnvelope(row, db);
  if (row.channel_kind !== "dm") return envelope;
  const peer = db.prepare(
    `SELECT m.name FROM channel_member cm JOIN member m ON m.id=cm.member_id
     WHERE cm.channel_id=? AND cm.member_id<>? AND cm.left_at IS NULL AND m.deleted_at IS NULL
     ORDER BY m.kind,m.name LIMIT 1`,
  ).get(row.channel_id, agentId);
  if (peer) envelope.channel_name = peer.name;
  return envelope;
}

export function replyCount(db, row) {
  if (row.channel_kind === "thread") return 0;
  return threadReplyCount(db, row.root_message_id || row.id);
}

// 按 rootId 统计线程内回复数（不含 root 副本）。mention 流程的 root 落在
// 线程频道内，row 视角的 replyCount 会误判为 0，故事件源直接用本函数。
export function threadReplyCount(db, rootId) {
  return Number(db.prepare(
    `SELECT COUNT(*) AS n FROM message m
     JOIN channel c ON c.id=m.channel_id
     WHERE c.kind='thread' AND c.root_message_id=? AND m.id<>?`,
  ).get(rootId, rootId).n);
}

export function toHumanMessage(db, row) {
  const deliveryMessageId = row.channel_kind === "thread"
    ? row.id
    : row.root_message_id || row.id;
  const decision = db.prepare(
    "SELECT * FROM route_decision WHERE message_id=?",
  ).get(deliveryMessageId);
  const route = decision ? {
    id: decision.id,
    state: decision.state,
    reason: decision.route_reason,
    detail: decision.route_detail,
    heldReason: decision.held_reason || null,
    releasedAt: decision.released_at || null,
    candidateIds: JSON.parse(decision.candidate_ids_json),
    finalAgentIds: JSON.parse(decision.final_agent_ids_json),
    suggestion: decision.suggestion_json ? JSON.parse(decision.suggestion_json) : null,
    top1: decision.top1,
    top2: decision.top2,
    margin: decision.margin,
    latencyMs: decision.latency_ms,
    breakerState: decision.breaker_state,
  } : null;
  // 任务摘要就地查询（tasks.js 依赖本模块，不能反向 import 造成循环）。
  const taskRow = db.prepare(
    `SELECT task_number,status,title,message_id FROM task
     WHERE deleted_at IS NULL AND message_id IN (?,?) LIMIT 1`,
  ).get(row.id, row.root_message_id || row.id);
  return {
    ...toEnvelope(row, db),
    senderId: row.sender_id,
    channelId: row.channel_id,
    channelKind: row.channel_kind,
    task: taskRow ? {
      taskNumber: Number(taskRow.task_number),
      status: taskRow.status,
      title: taskRow.title,
    } : null,
    target: formatTarget({
      kind: row.channel_kind,
      name: row.db_channel_name,
      short_id: row.short_id,
    }, { name: row.parent_name }),
    rootMessageId: row.root_message_id || row.channel_root_message_id || null,
    replyCount: replyCount(db, row),
    route,
    fanout: db.prepare(
      `SELECT d.id AS deliveryId,d.agent_id AS agentId,
              COALESCE(a.display_name,a.name) AS agentName,
              d.seq AS deliverySeq,d.state,d.attempts,d.route_reason AS routeReason,
              d.route_detail AS routeDetail,d.route_decision_id AS routeDecisionId
       FROM delivery d
       JOIN member a ON a.id=d.agent_id
       WHERE d.message_id=?
       ORDER BY d.seq`,
    ).all(deliveryMessageId).map((delivery) => ({
      ...delivery,
      deliverySeq: Number(delivery.deliverySeq),
      attempts: Number(delivery.attempts),
      automatic: ["auto", "conversation_owner", "jev_expert", "jev_owner", "channel_default", "sole_available"].includes(delivery.routeReason),
      sent: delivery.state !== "pending",
    })),
    reactions: db.prepare(
      "SELECT member_id AS memberId,reaction,created_at AS createdAt FROM reaction WHERE message_id=?",
    ).all(row.id),
  };
}

export function toSearchResult(db, row) {
  const isThread = row.channel_kind === "thread";
  const parentMessageId = row.root_message_id || null;
  const parentMessage = parentMessageId ? getMessageById(db, parentMessageId) : null;
  return {
    id: row.id,
    seq: Number(row.seq),
    channelId: row.channel_id,
    threadId: row.thread_id || (isThread ? row.channel_id : null),
    parentMessageId,
    parentMessageContent: parentMessage?.content || null,
    parentChannelId: isThread ? row.parent_channel_id : row.channel_id,
    parentChannelName: isThread ? row.parent_name : row.db_channel_name,
    parentChannelType: contractChannelType(isThread ? row.parent_kind : row.channel_kind),
    parentChannelArchivedAt: isThread ? row.parent_archived_at || null : row.channel_archived_at || null,
    senderId: row.sender_id,
    senderType: row.sender_type,
    senderName: row.sender_display_name || row.sender_name,
    channelName: isThread ? row.short_id : row.db_channel_name,
    channelType: contractChannelType(row.channel_kind),
    channelArchivedAt: row.channel_archived_at || null,
    content: row.content,
    snippet: row.content.slice(0, 240),
    createdAt: row.created_at,
  };
}

export function markRead(db, memberId, channelId, seq) {
  db.prepare(
    `INSERT INTO member_read (member_id,channel_id,last_read_seq) VALUES (?,?,?)
     ON CONFLICT(member_id,channel_id) DO UPDATE SET
       last_read_seq=MAX(member_read.last_read_seq,excluded.last_read_seq)`,
  ).run(memberId, channelId, Number(seq) || 0);
}

export function searchMessages(db, query, options = {}) {
  if (typeof options === "number") options = { limit: options };
  const limit = boundedLimit(options.limit);
  const offset = Math.max(0, Math.min(10_000, Math.floor(Number(options.offset) || 0)));
  const clauses = [];
  const params = [];
  const text = String(query ?? "").trim();
  if (text) {
    clauses.push("m.content LIKE ?");
    params.push(`%${text}%`);
  }
  if (options.memberId) {
    clauses.push(`EXISTS (
      SELECT 1 FROM channel_member visible_cm
      WHERE visible_cm.channel_id=m.channel_id AND visible_cm.member_id=? AND visible_cm.left_at IS NULL
    )`);
    params.push(options.memberId);
  }
  if (options.channelId) {
    clauses.push("m.channel_id=?");
    params.push(options.channelId);
  }
  if (options.sender) {
    clauses.push("lower(s.name)=lower(?)");
    params.push(options.sender);
  }
  if (options.senderId) {
    clauses.push("m.sender_id=?");
    params.push(options.senderId);
  }
  if (options.before) {
    clauses.push("m.created_at<?");
    params.push(options.before);
  }
  if (options.after) {
    clauses.push("m.created_at>?");
    params.push(options.after);
  }
  const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
  const rows = db.prepare(
    `${MESSAGE_SELECT}${where} ORDER BY m.created_at DESC,m.id DESC LIMIT ? OFFSET ?`,
  ).all(...params, limit + 1, offset);
  return { rows: rows.slice(0, limit), hasMore: rows.length > limit };
}
