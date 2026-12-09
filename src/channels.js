import { config } from "./config.js";
import { validUnicodeName } from "./nameRules.js";
import { now, normalizeMentionKey, withTransaction } from "./db.js";
import { isUuid, parseTarget, shortId, uuid } from "./ids.js";
import { getMemberByHandle, getMemberById, listMembers } from "./members.js";

export const GENERAL_CHANNEL_ID = "66666666-6666-6666-6666-666666666666";
export const ALL_CHANNEL_NAME = "ALL";

const CHANNEL_SELECT = `
  SELECT c.*, p.name AS parent_name, p.kind AS parent_kind, p.short_id AS parent_short_id
  FROM channel c LEFT JOIN channel p ON p.id = c.parent_channel_id
`;

export function getChannelById(db, id) {
  return db.prepare(`${CHANNEL_SELECT} WHERE c.id = ?`).get(id);
}

function canonicalChannelName(name) {
  const normalized = String(name || "").replace(/^#+/, "");
  return ["all", "general"].includes(normalized.toLowerCase())
    ? ALL_CHANNEL_NAME
    : normalized;
}

export function getChannelByName(db, name, ownerId) {
  const canonical = canonicalChannelName(name);
  // ownerId 传入时按 owner 域解析（每个用户有自己的 #ALL）；
  // 未传入保持全局解析（兼容存量调用方）。
  if (ownerId !== undefined) {
    return db.prepare(
      `${CHANNEL_SELECT} WHERE c.server_id = ? AND c.owner_id = ? AND c.name = ? AND c.kind <> 'thread' AND c.archived_at IS NULL`,
    ).get(config.serverId, ownerId, canonical);
  }
  return db.prepare(
    `${CHANNEL_SELECT} WHERE c.server_id = ? AND c.name = ? AND c.kind <> 'thread' AND c.archived_at IS NULL`,
  ).get(config.serverId, canonical);
}

export function normalizeChannelName(value) {
  return String(value || "").trim().replace(/^#+/, "").toLowerCase();
}

export function validChannelName(name) {
  return validUnicodeName(name);
}

export function createChannel(db, spec) {
  const timestamp = now();
  const id = spec.id || uuid();
  const channel = withTransaction(db, () => {
    db.prepare(
      `INSERT INTO channel
        (id,server_id,owner_id,kind,name,description,parent_channel_id,short_id,root_message_id,created_at,default_agent_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      spec.serverId || config.serverId,
      // 未显式指定 owner 的频道默认归属 admin（与 v16 迁移回填语义一致）。
      spec.ownerId === undefined ? config.humanId : spec.ownerId,
      spec.kind || "public",
      id === GENERAL_CHANNEL_ID ? ALL_CHANNEL_NAME : spec.name,
      spec.description || null,
      spec.parentChannelId || null,
      spec.shortId || null,
      spec.rootMessageId || null,
      timestamp,
      null,
    );
    for (const memberId of spec.memberIds || []) addChannelMember(db, id, memberId);
    if (spec.defaultAgentId) setChannelDefaultAgent(db, id, spec.defaultAgentId);
    return getChannelById(db, id);
  });
  return channel;
}

export function addChannelMember(db, channelId, memberId, role = "member") {
  const timestamp = now();
  db.prepare(
    `INSERT INTO channel_member (channel_id,member_id,role,joined_at)
     VALUES (?,?,?,?)
     ON CONFLICT(channel_id,member_id) DO UPDATE SET left_at=NULL, role=excluded.role`,
  ).run(channelId, memberId, role, timestamp);
  // 成员资格继承：加入父频道即加入其全部已有 thread，
  // 否则历史 thread 内的附件/群文件对新成员不可见。
  db.prepare(
    `INSERT INTO channel_member (channel_id,member_id,role,joined_at)
     SELECT t.id,?,?,? FROM channel t
     WHERE t.parent_channel_id=? AND t.kind='thread'
     ON CONFLICT(channel_id,member_id) DO UPDATE SET left_at=NULL, role=excluded.role`,
  ).run(memberId, role, timestamp, channelId);
}

export function setChannelDefaultAgent(db, channelId, agentId) {
  if (agentId == null || agentId === "") {
    db.prepare("UPDATE channel SET default_agent_id=NULL WHERE id=?").run(channelId);
    return;
  }
  const member = db.prepare(
    `SELECT m.id FROM channel_member cm JOIN member m ON m.id=cm.member_id
     WHERE cm.channel_id=? AND cm.member_id=? AND cm.left_at IS NULL
       AND m.kind='agent' AND m.deleted_at IS NULL`,
  ).get(channelId, agentId);
  if (!member) {
    const error = new Error("default agent must be an active channel member");
    error.statusCode = 400;
    error.code = "invalid_channel_default_agent";
    throw error;
  }
  db.prepare("UPDATE channel SET default_agent_id=? WHERE id=?").run(agentId, channelId);
}

export function removeChannelMember(db, channelId, memberId) {
  const channel = getChannelById(db, channelId);
  // 每个 owner 的 #ALL 都是系统频道：Agent 不可被移出。
  if (channel?.name === ALL_CHANNEL_NAME && channel.kind === "public") {
    const member = db.prepare("SELECT kind FROM member WHERE id=?").get(memberId);
    if (member?.kind === "agent") {
      const error = new Error("agents cannot be removed from #ALL");
      error.statusCode = 400;
      error.code = "system_channel_membership";
      throw error;
    }
  }
  db.prepare("UPDATE channel_member SET left_at = ? WHERE channel_id = ? AND member_id = ?")
    .run(now(), channelId, memberId);
  // 与加入对称：移出父频道同步移出全部 thread，避免残留成员资格。
  db.prepare(
    `UPDATE channel_member SET left_at=? WHERE member_id=? AND channel_id IN (
       SELECT id FROM channel WHERE parent_channel_id=? AND kind='thread'
     )`,
  ).run(now(), memberId, channelId);
  db.prepare("UPDATE channel SET default_agent_id=NULL WHERE id=? AND default_agent_id=?")
    .run(channelId, memberId);
}

// 人类成员离开/被移出时，其创建且仍在频道内的 Agent 随人移出（含子 thread）。
export function removeAgentsCreatedBy(db, channelId, humanId) {
  const agents = db.prepare(
    `SELECT m.* FROM member m JOIN channel_member cm ON cm.member_id = m.id
     WHERE cm.channel_id = ? AND cm.left_at IS NULL
       AND m.kind = 'agent' AND m.deleted_at IS NULL AND m.creator_id = ?`,
  ).all(channelId, humanId);
  for (const agent of agents) removeChannelMember(db, channelId, agent.id);
  return agents;
}

export function listChannelMembers(db, channelId) {
  return db.prepare(
    `SELECT m.*, cm.role AS channel_role, cm.joined_at, cm.muted_at
     FROM channel_member cm JOIN member m ON m.id = cm.member_id
     WHERE cm.channel_id = ? AND cm.left_at IS NULL AND m.deleted_at IS NULL
     ORDER BY m.kind,m.name`,
  ).all(channelId);
}

// 批量装配多个频道的成员：一次 IN 查询代替逐频道 N+1。
export function listChannelMembersByChannel(db, channelIds) {
  const byChannel = new Map();
  if (channelIds.length === 0) return byChannel;
  const placeholders = channelIds.map(() => "?").join(",");
  for (const row of db.prepare(
    `SELECT cm.channel_id, m.*, cm.role AS channel_role, cm.joined_at, cm.muted_at
     FROM channel_member cm JOIN member m ON m.id = cm.member_id
     WHERE cm.channel_id IN (${placeholders}) AND cm.left_at IS NULL AND m.deleted_at IS NULL
     ORDER BY m.kind,m.name`,
  ).all(...channelIds)) {
    const { channel_id: channelId, ...member } = row;
    if (!byChannel.has(channelId)) byChannel.set(channelId, []);
    byChannel.get(channelId).push(member);
  }
  return byChannel;
}

export function listChannels(db, { memberId = null, includeThreads = false } = {}) {
  const clauses = ["c.server_id = ?", "c.archived_at IS NULL"];
  const params = [config.serverId];
  if (!includeThreads) clauses.push("c.kind <> 'thread'");
  if (memberId) {
    clauses.push("EXISTS (SELECT 1 FROM channel_member cm WHERE cm.channel_id=c.id AND cm.member_id=? AND cm.left_at IS NULL)");
    params.push(memberId);
  }
  return db.prepare(`${CHANNEL_SELECT} WHERE ${clauses.join(" AND ")} ORDER BY c.created_at,c.name`).all(...params);
}

export function syncGeneralMembers(db, ownerId = config.humanId) {
  const timestamp = now();
  const general = getChannelByName(db, ALL_CHANNEL_NAME, ownerId);
  if (!general) return;
  // 只同步该 owner 创建的 Agent，不同用户的 Agent 互不可见。
  db.prepare(
    `INSERT INTO channel_member (channel_id,member_id,role,joined_at)
     SELECT ?,id,'member',? FROM member
     WHERE kind='agent' AND deleted_at IS NULL AND creator_id=?
     ON CONFLICT(channel_id,member_id) DO UPDATE SET left_at=NULL`,
  ).run(general.id, timestamp, ownerId);
  // 重启主路径同样传播到 #ALL 的全部已有 thread（裸 SQL 不走 addChannelMember）。
  db.prepare(
    `INSERT INTO channel_member (channel_id,member_id,role,joined_at)
     SELECT t.id,m.id,'member',? FROM channel t
     JOIN member m ON m.kind='agent' AND m.deleted_at IS NULL AND m.creator_id=?
     WHERE t.parent_channel_id=? AND t.kind='thread'
     ON CONFLICT(channel_id,member_id) DO UPDATE SET left_at=NULL`,
  ).run(timestamp, ownerId, general.id);
  db.prepare(
    `UPDATE channel_member SET left_at=? WHERE member_id IN (
       SELECT id FROM member WHERE kind='agent' AND (deleted_at IS NOT NULL OR creator_id<>?)
     ) AND channel_id IN (
       SELECT id FROM channel WHERE id=? OR (parent_channel_id=? AND kind='thread')
     )`,
  ).run(timestamp, ownerId, general.id, general.id);
}

// 启动时一次性存量回填：thread 缺少"从未加入过"的父频道活跃成员时补齐。
// 幂等；已有行（含显式移出 left_at 非空）一律不动，不复活显式移出。
export function backfillThreadMembers(db) {
  db.prepare(
    `INSERT INTO channel_member (channel_id,member_id,role,joined_at)
     SELECT t.id,cm.member_id,cm.role,?
     FROM channel t
     JOIN channel_member cm ON cm.channel_id=t.parent_channel_id AND cm.left_at IS NULL
     JOIN member m ON m.id=cm.member_id AND m.deleted_at IS NULL
     WHERE t.kind='thread'
       AND NOT EXISTS (
         SELECT 1 FROM channel_member x WHERE x.channel_id=t.id AND x.member_id=cm.member_id
       )`,
  ).run(now());
}

export function ensureGeneral(db, ownerId = config.humanId) {
  // admin（首个用户）沿用固定 GENERAL_CHANNEL_ID；其他用户各自一个 #ALL。
  let channel = ownerId === config.humanId
    ? getChannelById(db, GENERAL_CHANNEL_ID)
    : getChannelByName(db, ALL_CHANNEL_NAME, ownerId);
  if (!channel) {
    channel = createChannel(db, {
      id: ownerId === config.humanId ? GENERAL_CHANNEL_ID : uuid(),
      kind: "public",
      name: ALL_CHANNEL_NAME,
      ownerId,
      memberIds: listMembers(db, null, ownerId).map((member) => member.id),
    });
  } else if (channel.name !== ALL_CHANNEL_NAME || channel.archived_at) {
    db.prepare("UPDATE channel SET name=?,archived_at=NULL WHERE id=?")
      .run(ALL_CHANNEL_NAME, channel.id);
  }
  syncGeneralMembers(db, ownerId);
  return getChannelByName(db, ALL_CHANNEL_NAME, ownerId);
}

export function ensureDm(db, firstMemberId, secondMemberId) {
  if (firstMemberId === secondMemberId) throw new Error("cannot create a DM with yourself");
  const ids = [firstMemberId, secondMemberId].sort();
  const name = `dm:${ids[0]}:${ids[1]}`;
  let channel = db.prepare(`${CHANNEL_SELECT} WHERE c.server_id=? AND c.kind='dm' AND c.name=?`)
    .get(config.serverId, name);
  if (!channel) {
    // DM 的 owner 取人类一方（人类↔本人 Agent 的私聊）。
    const first = getMemberById(db, firstMemberId);
    const ownerId = first?.kind === "human" ? firstMemberId : secondMemberId;
    channel = createChannel(db, { kind: "dm", name, ownerId, memberIds: ids });
  } else if (channel.archived_at) {
    // 删除私聊只是归档隐藏：再次发起会话时复活原行，历史消息保留。
    db.prepare("UPDATE channel SET archived_at=NULL WHERE id=?").run(channel.id);
    channel = getChannelById(db, channel.id);
  }
  return channel;
}

// sender 的租户域：human → 自身 id；agent → creator_id。
export function ownerOfSender(db, senderId) {
  if (!senderId) return undefined;
  const sender = getMemberById(db, senderId);
  if (!sender) return undefined;
  return sender.kind === "human" ? sender.id : (sender.creator_id || null);
}

export function scopedMember(db, handle, ownerId) {
  if (ownerId === undefined) return getMemberByHandle(db, handle);
  const ownAgent = getMemberByHandle(db, handle, ownerId);
  if (ownAgent) return ownAgent;
  // human 的 creator_id 为 NULL，只允许命中 sender 自己（人类间完全隔离）。
  const human = getMemberByHandle(db, handle, null);
  return human && human.kind === "human" && human.id === ownerId ? human : null;
}

// 共享群的任务指派解析：在频道活跃成员（人类/Agent 混排）中按 handle
// 精确匹配；同名命中多个成员时抛出 409，交由调用方拒绝指派。
export function channelMemberByHandle(db, channelId, handle) {
  const key = normalizeMentionKey(handle);
  if (!key) return null;
  const rows = db.prepare(
    `SELECT m.* FROM channel_member cm JOIN member m ON m.id = cm.member_id
     WHERE cm.channel_id = ? AND cm.left_at IS NULL AND m.deleted_at IS NULL`,
  ).all(channelId);
  const matches = rows.filter((member) => (
    normalizeMentionKey(member.name) === key
    || normalizeMentionKey(member.display_name || "") === key
    || normalizeMentionKey(member.mention_key || "") === key
  ));
  if (matches.length > 1) {
    const error = new Error(`assignee @${handle} is ambiguous in this channel`);
    error.statusCode = 409;
    error.code = "ambiguous_assignee";
    throw error;
  }
  return matches[0] || null;
}

// 名称寻址：先按 owner 域解析；未命中再按 channel_member 成员关系放行。
// 邀请制群聊的 owner 是邀请人，被邀请人及其 Agent 的 owner 域查不到该频道，
// 但投递侧按成员关系判定——寻址必须同口径，否则「收得到 @ 却回不出去」。
// 同名频道跨多个 owner 域且都是成员时取最早创建的，保证解析确定性。
// 回退从成员侧驱动 JOIN，命中 channel_member(member_id, channel_id) 索引。
function resolveChannelByName(db, name, ownerId, senderId) {
  const owned = getChannelByName(db, name, ownerId);
  if (owned || !senderId || ownerId === undefined) return owned || null;
  return db.prepare(
    `${CHANNEL_SELECT} JOIN channel_member cm ON cm.channel_id = c.id AND cm.left_at IS NULL
     WHERE cm.member_id=? AND c.server_id=? AND c.name=? AND c.kind <> 'thread' AND c.archived_at IS NULL
     ORDER BY c.created_at LIMIT 1`,
  ).get(senderId, config.serverId, canonicalChannelName(name)) || null;
}

export function resolveTarget(db, rawTarget, { senderId = null } = {}) {
  const raw = String(rawTarget || "").trim();
  const ownerId = ownerOfSender(db, senderId);
  if (isUuid(raw)) {
    const channel = getChannelById(db, raw) || null;
    if (!channel || ownerId === undefined) return channel;
    // 跨租户访问一律拒绝；同 owner 或频道成员放行。
    if (channel.owner_id === ownerId) return channel;
    const member = db.prepare(
      "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
    ).get(channel.id, senderId);
    return member ? channel : null;
  }
  const parsed = parseTarget(raw);
  if (!parsed) return null;
  if (parsed.kind === "channel") return resolveChannelByName(db, parsed.name, ownerId, senderId);
  if (parsed.kind === "thread") {
    const parent = resolveChannelByName(db, parsed.name, ownerId, senderId);
    if (!parent) return null;
    return db.prepare(
      `${CHANNEL_SELECT} WHERE c.server_id=? AND c.kind='thread' AND c.short_id=? AND c.parent_channel_id=?`,
    ).get(config.serverId, parsed.shortId, parent.id) || null;
  }
  const other = scopedMember(db, parsed.name, ownerId);
  if (!other || !senderId || other.id === senderId) return null;
  return ensureDm(db, senderId, other.id);
}

export function createThread(db, parentChannelId, rootMessageId, { shortId: shortIdOverride = null } = {}) {
  const existing = db.prepare(`${CHANNEL_SELECT} WHERE c.kind='thread' AND c.root_message_id=?`)
    .get(rootMessageId);
  if (existing) return existing;
  const parent = getChannelById(db, parentChannelId);
  if (!parent || parent.kind === "thread") throw new Error("threads cannot be nested");
  const id = uuid();
  return createChannel(db, {
    id,
    kind: "thread",
    name: parent.name,
    parentChannelId,
    ownerId: parent.owner_id,
    // Task threads are addressed by the CLI as #channel:<first 8 of the anchor
    // message id>, so the short id has to be derived from the message, not from
    // the freshly minted thread uuid.
    shortId: shortIdOverride || shortId(id),
    rootMessageId,
    memberIds: listChannelMembers(db, parentChannelId).map((member) => member.id),
  });
}

export function listThreads(db, parentChannelId) {
  return db.prepare(
    `${CHANNEL_SELECT} WHERE c.parent_channel_id=? AND c.kind='thread' ORDER BY c.created_at`,
  ).all(parentChannelId);
}

export function assertChannelMember(db, channelId, memberId) {
  const row = db.prepare(
    "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
  ).get(channelId, memberId);
  if (!row) {
    const error = new Error("member is not in this channel");
    error.statusCode = 403;
    error.code = "channel_membership_required";
    throw error;
  }
}

// 禁言记在频道成员行上，讨论室（thread）继承父频道的禁言态：
// 被禁言成员可读不可发言；群主不可被禁言由 API 层保证。
export function assertHumanNotMuted(db, channel, memberId) {
  const scopeId = channel.kind === "thread" ? channel.parent_channel_id : channel.id;
  const row = db.prepare(
    "SELECT muted_at FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
  ).get(scopeId, memberId);
  if (row?.muted_at) {
    const error = new Error("you are muted in this channel and cannot send messages");
    error.statusCode = 403;
    error.code = "member_muted";
    throw error;
  }
}
