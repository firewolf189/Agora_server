import { getChannelById } from "./channels.js";
import { markRead } from "./messages.js";

// 人类未读汇总：按 member_read 游标统计每个会话的未读消息，
// 并列出「@我」的未读消息（含 thread）。查询全部批量装配，
// 不做逐频道回表，避免在 TDDL 跨城链路上放大成 N+1。
export function unreadSummary(db, memberId, { limit = 100 } = {}) {
  const channels = memberChannels(db, memberId);
  const empty = { mentions: [], counts: {}, mentionCounts: {}, firstUnreadSeqs: {}, total: 0 };
  if (!channels.length) return empty;

  const cursors = new Map();
  for (const row of db.prepare(
    `SELECT channel_id, last_read_seq FROM member_read
     WHERE member_id = ? AND channel_id IN (${channels.map(() => "?").join(",")})`,
  ).all(memberId, ...channels.map((channel) => channel.id))) {
    cursors.set(row.channel_id, Number(row.last_read_seq) || 0);
  }

  const pending = channels.filter(
    (channel) => Number(channel.seq_counter) > (cursors.get(channel.id) || 0),
  );
  if (!pending.length) return empty;

  const { conditions, params } = visibilityConditions(pending, cursors, channels);
  const mentionNeedle = mentionNeedleFor(memberId);

  const counts = {};
  const mentionCounts = {};
  const firstUnreadSeqs = {};
  for (const row of db.prepare(
    `SELECT channel_id, COUNT(*) AS count, MIN(seq) AS first_seq,
            SUM(CASE WHEN mentions_json LIKE ? THEN 1 ELSE 0 END) AS mentions
     FROM message
     WHERE sender_id<>? AND (${conditions})
     GROUP BY channel_id`,
  ).all(mentionNeedle, memberId, ...params)) {
    counts[row.channel_id] = Number(row.count) || 0;
    firstUnreadSeqs[row.channel_id] = Number(row.first_seq) || 0;
    const mentions = Number(row.mentions) || 0;
    if (mentions) mentionCounts[row.channel_id] = mentions;
  }

  const rows = db.prepare(
    `SELECT id, channel_id, seq, sender_id, content, created_at
     FROM message
     WHERE sender_id<>? AND mentions_json LIKE ? AND (${conditions})
     ORDER BY created_at DESC, seq DESC
     LIMIT ?`,
  ).all(memberId, mentionNeedle, ...params, Math.max(1, Math.min(500, Number(limit) || 100)));

  return {
    mentions: toMentionItems(db, rows, channels, memberId),
    counts,
    mentionCounts,
    // 首条未读消息的 seq：前端进入会话时据此把窗口定位到未读起点，
    // 与 counts 出自同一条聚合查询，不额外增加 SQL 往返。
    firstUnreadSeqs,
    total: Object.values(mentionCounts).reduce((sum, value) => sum + value, 0),
  };
}

// 「@我」历史：不受读游标限制，已读的 @ 仍可按时间倒序翻到，
// 点击定位复用前端既有的频道 / thread 跳转链路。
export function mentionHistory(db, memberId, { limit = 30, offset = 0 } = {}) {
  const size = Math.max(1, Math.min(100, Math.floor(Number(limit)) || 30));
  const skip = Math.max(0, Math.min(10_000, Math.floor(Number(offset)) || 0));
  const channels = memberChannels(db, memberId);
  if (!channels.length) return { mentions: [], hasMore: false };

  const { conditions, params } = visibilityConditions(channels);
  const rows = db.prepare(
    `SELECT id, channel_id, seq, sender_id, content, created_at
     FROM message
     WHERE sender_id<>? AND mentions_json LIKE ? AND (${conditions})
     ORDER BY created_at DESC, seq DESC, id DESC
     LIMIT ? OFFSET ?`,
  ).all(memberId, mentionNeedleFor(memberId), ...params, size + 1, skip);

  return {
    mentions: toMentionItems(db, rows.slice(0, size), channels, memberId),
    hasMore: rows.length > size,
  };
}

export function markChannelRead(db, memberId, channelId, seq) {
  const channel = getChannelById(db, channelId);
  if (!channel) return null;
  const target = Math.max(0, Math.min(Number(channel.seq_counter) || 0, Math.floor(Number(seq) || 0)));
  markRead(db, memberId, channelId, target);
  // 侧栏把 thread 未读并进父频道徽标；进入父频道却只推进父频道游标的话，
  // thread 里的未读永远清不掉，徽标会被「看不见的未读」钉死。
  if (channel.kind !== "thread") {
    // 只回填仍落后的 thread：父频道阅读会被前端反复触发，
    // 全量回填会在 TDDL 上放大成写风暴。
    for (const thread of db.prepare(
      `SELECT c.id, c.seq_counter
       FROM channel_member cm
       JOIN channel c ON c.id = cm.channel_id
       LEFT JOIN member_read mr ON mr.channel_id = c.id AND mr.member_id = cm.member_id
       WHERE cm.member_id = ? AND cm.left_at IS NULL AND c.archived_at IS NULL
         AND c.kind = 'thread' AND c.parent_channel_id = ?
         AND COALESCE(mr.last_read_seq, 0) < c.seq_counter`,
    ).all(memberId, channel.id)) {
      markRead(db, memberId, thread.id, Number(thread.seq_counter) || 0);
    }
  }
  return target;
}

function memberChannels(db, memberId) {
  return db.prepare(
    `SELECT c.id, c.kind, c.name, c.parent_channel_id, c.root_message_id, c.seq_counter
     FROM channel_member cm
     JOIN channel c ON c.id = cm.channel_id
     WHERE cm.member_id = ? AND cm.left_at IS NULL AND c.archived_at IS NULL`,
  ).all(memberId);
}

function mentionNeedleFor(memberId) {
  return `%"${memberId}"%`;
}

// thread 摘要（父频道里带 thread_id 的镜像行）不重复展示，否则同一次
// @ 会在线程与父频道各出现一次；真正的 thread 消息在 kind=thread 频道里。
// 例外：被就地开成 thread 的父消息本身会带上 thread_id，它仍是父频道
// 里一条真实消息，按 root_message_id 白名单保留，否则会凭空丢未读。
// cursors 为空表示不按读游标过滤（历史查询）。
function visibilityConditions(channels, cursors = null, rootSource = channels) {
  const rootsByParent = new Map();
  for (const channel of rootSource) {
    if (channel.kind !== "thread" || !channel.parent_channel_id || !channel.root_message_id) continue;
    const list = rootsByParent.get(channel.parent_channel_id) || [];
    list.push(channel.root_message_id);
    rootsByParent.set(channel.parent_channel_id, list);
  }
  const conditions = channels.map((channel) => {
    if (channel.kind === "thread") {
      return cursors ? "(channel_id=? AND seq>?)" : "(channel_id=?)";
    }
    const roots = rootsByParent.get(channel.id) || [];
    const keepRoot = roots.length ? ` OR id IN (${roots.map(() => "?").join(",")})` : "";
    const seq = cursors ? " AND seq>?" : "";
    return `(channel_id=?${seq} AND (thread_id IS NULL${keepRoot}))`;
  }).join(" OR ");
  const params = channels.flatMap((channel) => {
    const roots = channel.kind === "thread" ? [] : (rootsByParent.get(channel.id) || []);
    return cursors ? [channel.id, cursors.get(channel.id) || 0, ...roots] : [channel.id, ...roots];
  });
  return { conditions, params };
}

function toMentionItems(db, rows, channels, memberId) {
  const channelById = new Map(channels.map((channel) => [channel.id, channel]));
  const senderIds = [...new Set(rows.map((row) => row.sender_id))];
  const senders = new Map();
  if (senderIds.length) {
    for (const member of db.prepare(
      `SELECT id, name, display_name FROM member WHERE id IN (${senderIds.map(() => "?").join(",")})`,
    ).all(...senderIds)) {
      senders.set(member.id, member);
    }
  }

  const dmChannelIds = [...new Set(rows
    .map((row) => channelById.get(row.channel_id))
    .filter((channel) => channel?.kind === "dm")
    .map((channel) => channel.id))];
  const dmPeers = new Map();
  if (dmChannelIds.length) {
    for (const peer of db.prepare(
      `SELECT cm.channel_id, m.display_name, m.name
       FROM channel_member cm
       JOIN member m ON m.id = cm.member_id
       WHERE cm.channel_id IN (${dmChannelIds.map(() => "?").join(",")})
         AND cm.member_id<>? AND cm.left_at IS NULL AND m.deleted_at IS NULL`,
    ).all(...dmChannelIds, memberId)) {
      dmPeers.set(peer.channel_id, peer);
    }
  }

  return rows.flatMap((row) => {
    const channel = channelById.get(row.channel_id);
    if (!channel) return [];
    const sender = senders.get(row.sender_id);
    const peer = channel.kind === "dm" ? dmPeers.get(channel.id) : null;
    const parent = channel.parent_channel_id
      ? channelById.get(channel.parent_channel_id) || getChannelById(db, channel.parent_channel_id)
      : null;
    const text = String(row.content || "").replace(/\s+/g, " ").trim();
    return [{
      messageId: row.id,
      seq: Number(row.seq),
      channelId: channel.id,
      channelKind: channel.kind,
      channelName: channel.kind === "dm"
        ? (peer?.display_name || peer?.name || channel.name)
        : (channel.kind === "thread"
          ? (parent?.name || channel.name)
          : channel.name),
      parentChannelId: channel.parent_channel_id || null,
      parentChannelName: channel.kind === "thread" ? (parent?.name || null) : null,
      senderId: row.sender_id,
      senderName: sender?.display_name || sender?.name || null,
      snippet: text.length > 120 ? `${text.slice(0, 120)}…` : text,
      createdAt: row.created_at,
    }];
  });
}
