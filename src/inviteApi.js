import crypto from "node:crypto";
import { hashSignupIp } from "./attribution.js";
import { bearerToken, resolveDeviceSession, resolveSession } from "./auth.js";
import { writeAudit } from "./auditLog.js";
import { ALL_CHANNEL_NAME, addChannelMember, assertChannelMember, getChannelById, listChannelMembers, removeAgentsCreatedBy, removeChannelMember } from "./channels.js";
import { config } from "./config.js";
import { now, withTransaction } from "./db.js";
import { uuid } from "./ids.js";
import { appendMessage } from "./messages.js";
import { ensureSystemMember, SYSTEM_SENDER_ID } from "./reminderScheduler.js";
import { getClientIp } from "./requestIp.js";

const INVITE_KINDS = new Set(["public", "private"]);
const INVITE_CREATE_LIMIT = 20;
const INVITE_ACCEPT_LIMIT = 60;
const INVITE_WINDOW_MS = 60 * 60 * 1000;

function apiError(status, code, message) {
  const error = new Error(message);
  error.statusCode = status;
  error.code = code;
  return error;
}

function parseJson(rawBody) {
  if (!rawBody) return {};
  try {
    return JSON.parse(rawBody);
  } catch {
    throw apiError(400, "invalid_json", "request body must be valid JSON");
  }
}

function tokenDigest(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function inviteState(invite, at = Date.now()) {
  if (invite.revoked_at) return "revoked";
  if (Date.parse(invite.expires_at) <= at) return "expired";
  if (invite.max_uses != null && Number(invite.used_count) >= Number(invite.max_uses)) return "exhausted";
  return "active";
}

// 频道人类成员视图：role 以 channel.owner_id 判定，不依赖 channel_member.role。
export function humanChannelMembers(db, channel) {
  return db.prepare(
    `SELECT cm.joined_at, cm.muted_at, m.id AS member_id, m.name, m.display_name,
            m.avatar_url, a.id AS account_id
     FROM channel_member cm
     JOIN member m ON m.id = cm.member_id
     LEFT JOIN account a ON a.member_id = m.id
     WHERE cm.channel_id = ? AND cm.left_at IS NULL AND m.deleted_at IS NULL AND m.kind = 'human'
     ORDER BY cm.joined_at, m.name`,
  ).all(channel.id).map((row) => ({
    id: row.member_id,
    accountId: row.account_id || null,
    name: row.name,
    displayName: row.display_name || row.name,
    avatarUrl: row.avatar_url || null,
    role: channel.owner_id === row.member_id ? "owner" : "member",
    joinedAt: row.joined_at,
    mutedAt: row.muted_at || null,
  }));
}

export function createInviteApi({ db, hub, publicUrl }) {
  // 限流是可重建的短生命周期状态，内存即可（与设备码限流同模式）。
  const rateBuckets = new Map();

  function consumeRate(scope, key, limit) {
    const bucket = Math.floor(Date.now() / INVITE_WINDOW_MS);
    const bucketKey = `${scope}:${key}:${bucket}`;
    const count = (rateBuckets.get(bucketKey) || 0) + 1;
    rateBuckets.set(bucketKey, count);
    if (rateBuckets.size > 20_000) rateBuckets.clear();
    return count <= limit;
  }

  function limitKeyFromIp(req) {
    const ip = getClientIp(req);
    return hashSignupIp(ip, config.signupIpSalt) || ip;
  }

  // 每个 owner 的 #ALL 是系统频道：成员由系统同步，不允许邀请或加入。
  function assertInvitableChannel(channel) {
    if (channel.name === ALL_CHANNEL_NAME && channel.kind === "public") {
      throw apiError(400, "invalid_channel_kind", "the system channel cannot be shared by invite");
    }
  }

  function requireInviteChannel(channelId) {
    const channel = getChannelById(db, decodeURIComponent(channelId));
    if (!channel || channel.archived_at) {
      throw apiError(404, "channel_not_found", "channel does not exist");
    }
    if (!INVITE_KINDS.has(channel.kind)) {
      throw apiError(400, "invalid_channel_kind", "only channels can be shared by invite");
    }
    assertInvitableChannel(channel);
    return channel;
  }

  function isManager(req, channel, humanId) {
    return req.ctx?.role === "admin" || channel.owner_id === humanId;
  }

  // 人类离开/被移出时级联移出其带入的 Agent，并留审计与频道回执。
  function cascadeAgentsOf(channel, humanId, { actor, reason }) {
    const agents = removeAgentsCreatedBy(db, channel.id, humanId);
    for (const agent of agents) {
      writeAudit(db, {
        actor,
        action: "channel_agent_removed",
        targetRef: `${channel.id}:${agent.id}`,
        reason,
      });
    }
    return agents;
  }

  function emitAgentRosterChanges(channel, agents) {
    for (const agent of agents) {
      hub?.events.emit("channel.membership", {
        channelId: channel.id,
        parentChannelId: channel.parent_channel_id || null,
        memberId: agent.id,
        member: false,
      });
    }
  }

  function notifyCascadeReceipt(channel, humanId, agents) {
    if (!agents.length) return;
    // 回执只落父频道主时间线：Thread 内的离开不重复播报。
    if (channel.kind === "thread") return;
    try {
      ensureSystemMember(db);
      const human = db.prepare("SELECT name, display_name FROM member WHERE id = ?").get(humanId);
      const label = human?.display_name || human?.name || "该成员";
      const names = agents.map((agent) => `「${agent.display_name || agent.name}」`).join("、");
      const { message } = appendMessage(db, {
        channelId: channel.id,
        senderId: SYSTEM_SENDER_ID,
        senderType: "system",
        content: `@${label} 的 Agent ${names} 已随其移出本频道。`,
      });
      hub?.noteMessage?.(message);
    } catch {
      // 回执是体验兜底，失败不影响成员移出主流程
    }
  }

  function requireManager(req, channel, humanId) {
    if (!isManager(req, channel, humanId)) {
      throw apiError(403, "channel_owner_required", "only the channel owner or an admin can manage invites");
    }
  }

  function inviteView(invite) {
    const inviter = invite.created_by_id ? db.prepare("SELECT name, display_name FROM member WHERE id = ?").get(invite.created_by_id) : null;
    return {
      id: invite.id,
      note: invite.note || null,
      createdAt: invite.created_at,
      expiresAt: invite.expires_at,
      maxUses: invite.max_uses == null ? null : Number(invite.max_uses),
      usedCount: Number(invite.used_count),
      revokedAt: invite.revoked_at || null,
      lastUsedAt: invite.last_used_at || null,
      state: inviteState(invite),
      createdByDisplayName: inviter ? inviter.display_name || inviter.name : null,
      // v23 起明文 token 落库，列表可再次复制；旧行无 token 返回 null，
      // 前端引导重置链接。
      url: invite.token ? inviteUrl(invite.token, invite.channel_id) : null,
    };
  }

  function inviteUrl(token, channelId) {
    const base = String(publicUrl || "").replace(/\/+$/, "");
    return `${base}/app/join/${token}?utm_source=invite&utm_medium=channel&utm_campaign=${encodeURIComponent(channelId)}`;
  }

  function requireInviteByToken(token) {
    const invite = db.prepare(
      "SELECT * FROM channel_invite WHERE token_hash = ?",
    ).get(tokenDigest(token));
    if (!invite) throw apiError(404, "invite_not_found", "invite link is invalid");
    return invite;
  }

  async function handle(req, res, url, rawBody, { json }) {
    const humanId = req.ctx?.humanId || config.humanId;
    const inviteTokenMatch = url.pathname.match(/^\/api\/invites\/([^/]+)$/);
    if (inviteTokenMatch && req.method === "GET") {
      const invite = requireInviteByToken(decodeURIComponent(inviteTokenMatch[1]));
      const channel = getChannelById(db, invite.channel_id);
      if (!channel || channel.archived_at) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      assertInvitableChannel(channel);
      const state = inviteState(invite);
      if (state !== "active") {
        json(res, 400, { code: `invite_${state}`, state, channelId: channel.id });
        return true;
      }
      const inviter = invite.created_by_id
        ? db.prepare("SELECT name, display_name FROM member WHERE id = ?").get(invite.created_by_id)
        : null;
      // preview 是免会话能力 URL（req.ctx 不会被设置）：alreadyMember 必须按
      // 请求实际携带的会话判定，匿名/无效 token 视为非成员。若回退 config.humanId
      // （admin），群主恰为 admin 时恒返回 true，加入页只剩「你已是成员」，
      // 被移出的人类永远点不到「加入频道」。
      const previewToken = bearerToken(req, url);
      const previewSession = resolveSession(db, previewToken) || resolveDeviceSession(db, previewToken);
      const previewHumanId = previewSession?.humanId || null;
      const alreadyMember = previewHumanId ? Boolean(db.prepare(
        "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
      ).get(channel.id, previewHumanId)) : false;
      json(res, 200, {
        channel: { id: channel.id, name: channel.name, description: channel.description || null },
        inviterName: inviter ? inviter.display_name || inviter.name : null,
        expiresAt: invite.expires_at,
        oneTime: invite.max_uses != null && Number(invite.max_uses) <= 1,
        alreadyMember,
      });
      return true;
    }

    const acceptMatch = url.pathname.match(/^\/api\/invites\/([^/]+)\/accept$/);
    if (acceptMatch && req.method === "POST") {
      if (!consumeRate("invite-accept", limitKeyFromIp(req), INVITE_ACCEPT_LIMIT)) {
        json(res, 429, { code: "rate_limited", message: "too many join attempts, retry later" });
        return true;
      }
      const invite = requireInviteByToken(decodeURIComponent(acceptMatch[1]));
      const channel = getChannelById(db, invite.channel_id);
      if (!channel || channel.archived_at) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      assertInvitableChannel(channel);
      const state = inviteState(invite);
      if (state !== "active") {
        json(res, 400, { code: `invite_${state}`, state, channelId: channel.id });
        return true;
      }
      const joined = withTransaction(db, () => {
        const active = db.prepare(
          "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
        ).get(channel.id, humanId);
        if (active) return { joined: false };
        const consumed = db.prepare(
          `UPDATE channel_invite SET used_count = used_count + 1, last_used_at = ?
           WHERE id = ? AND revoked_at IS NULL
             AND (max_uses IS NULL OR used_count < max_uses)
           RETURNING used_count`,
        ).get(now(), invite.id);
        if (!consumed) {
          throw apiError(400, "invite_exhausted", "invite link has been used up");
        }
        addChannelMember(db, channel.id, humanId);
        return { joined: true };
      });
      if (joined.joined) {
        hub?.events.emit("channel.members.changed", {
          channelId: channel.id,
          parentChannelId: channel.parent_channel_id || null,
        });
      }
      json(res, 200, { ok: true, joined: joined.joined, channelId: channel.id, channelName: channel.name });
      return true;
    }

    const invitesMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/invites$/);
    if (invitesMatch && (req.method === "GET" || req.method === "POST")) {
      const channel = requireInviteChannel(invitesMatch[1]);
      requireManager(req, channel, humanId);
      if (req.method === "GET") {
        const rows = db.prepare(
          "SELECT * FROM channel_invite WHERE channel_id = ? ORDER BY created_at DESC",
        ).all(channel.id);
        json(res, 200, { invites: rows.map(inviteView) });
        return true;
      }
      if (!consumeRate("invite-create", req.ctx?.accountId || humanId, INVITE_CREATE_LIMIT)) {
        json(res, 429, { code: "rate_limited", message: "too many invites created, retry later" });
        return true;
      }
      const body = parseJson(rawBody);
      const note = body?.note == null ? null : String(body.note).trim().slice(0, 200) || null;
      const days = body?.expiresInDays == null ? 7 : Number(body.expiresInDays);
      if (!Number.isInteger(days) || days < 1 || days > 30) {
        throw apiError(400, "invalid_expiry", "expiresInDays must be an integer between 1 and 30");
      }
      const token = crypto.randomBytes(32).toString("base64url");
      const createdAt = now();
      const expiresAt = new Date(Date.parse(createdAt) + days * 24 * 3600 * 1000).toISOString();
      const inviteId = uuid();
      withTransaction(db, () => {
        db.prepare(
          `INSERT INTO channel_invite
             (id, channel_id, token_hash, token, created_by_id, note, created_at, expires_at, max_uses, used_count)
           VALUES (?,?,?,?,?,?,?,?,?,0)`,
        ).run(
          inviteId, channel.id, tokenDigest(token), token, humanId, note, createdAt, expiresAt,
          body?.oneTime ? 1 : null,
        );
        writeAudit(db, {
          actor: req.ctx?.accountId || humanId,
          action: "channel_invite_created",
          targetRef: `${channel.id}:${inviteId}`,
          reason: note || "channel invite",
        });
      });
      const invite = db.prepare("SELECT * FROM channel_invite WHERE id = ?").get(inviteId);
      json(res, 201, {
        invite: inviteView(invite),
        url: inviteUrl(token, channel.id),
      });
      return true;
    }

    const inviteDeleteMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/invites\/([^/]+)$/);
    if (inviteDeleteMatch && req.method === "DELETE") {
      const channel = requireInviteChannel(inviteDeleteMatch[1]);
      requireManager(req, channel, humanId);
      const invite = db.prepare(
        "SELECT * FROM channel_invite WHERE id = ? AND channel_id = ?",
      ).get(decodeURIComponent(inviteDeleteMatch[2]), channel.id);
      if (!invite) throw apiError(404, "invite_not_found", "invite does not exist");
      withTransaction(db, () => {
        if (!invite.revoked_at) {
          db.prepare("UPDATE channel_invite SET revoked_at = ? WHERE id = ?").run(now(), invite.id);
          writeAudit(db, {
            actor: req.ctx?.accountId || humanId,
            action: "channel_invite_revoked",
            targetRef: `${channel.id}:${invite.id}`,
            reason: invite.note || "channel invite",
          });
        }
      });
      json(res, 200, { ok: true, inviteId: invite.id, revokedAt: now() });
      return true;
    }

    // 重置链接：v23 之前创建的邀请只存哈希、无法再复制，群主可换新 token
    // （旧链接立即失效），保留备注/有效期/已用次数不变。仅 active 可重置。
    const inviteResetMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/invites\/([^/]+)\/reset-token$/);
    if (inviteResetMatch && req.method === "POST") {
      const channel = requireInviteChannel(inviteResetMatch[1]);
      requireManager(req, channel, humanId);
      const invite = db.prepare(
        "SELECT * FROM channel_invite WHERE id = ? AND channel_id = ?",
      ).get(decodeURIComponent(inviteResetMatch[2]), channel.id);
      if (!invite) throw apiError(404, "invite_not_found", "invite does not exist");
      const state = inviteState(invite);
      if (state !== "active") {
        throw apiError(400, `invite_${state}`, "only an active invite can be reset");
      }
      const token = crypto.randomBytes(32).toString("base64url");
      withTransaction(db, () => {
        db.prepare("UPDATE channel_invite SET token_hash = ?, token = ? WHERE id = ?")
          .run(tokenDigest(token), token, invite.id);
        writeAudit(db, {
          actor: req.ctx?.accountId || humanId,
          action: "channel_invite_token_reset",
          targetRef: `${channel.id}:${invite.id}`,
          reason: invite.note || "channel invite",
        });
      });
      const updated = db.prepare("SELECT * FROM channel_invite WHERE id = ?").get(invite.id);
      json(res, 200, { invite: inviteView(updated), url: inviteUrl(token, channel.id) });
      return true;
    }

    const leaveMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/leave$/);
    if (leaveMatch && req.method === "POST") {
      const channel = requireInviteChannel(leaveMatch[1]);
      if (channel.owner_id === humanId) {
        throw apiError(400, "owner_cannot_leave", "the channel owner cannot leave this channel");
      }
      assertChannelMember(db, channel.id, humanId);
      const cascaded = withTransaction(db, () => {
        const agents = cascadeAgentsOf(channel, humanId, {
          actor: req.ctx?.accountId || humanId,
          reason: "self_left",
        });
        removeChannelMember(db, channel.id, humanId);
        return agents;
      });
      emitAgentRosterChanges(channel, cascaded);
      hub?.events.emit("channel.membership", {
        channelId: channel.id,
        parentChannelId: channel.parent_channel_id || null,
        memberId: humanId,
        member: false,
      });
      hub?.events.emit("channel.members.changed", {
        channelId: channel.id,
        parentChannelId: channel.parent_channel_id || null,
      });
      notifyCascadeReceipt(channel, humanId, cascaded);
      json(res, 200, { ok: true, channelId: channel.id, left: true });
      return true;
    }

    const memberMuteMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/members\/([^/]+)\/mute$/);
    if (memberMuteMatch && req.method === "POST") {
      const accountId = decodeURIComponent(memberMuteMatch[2]);
      const account = db.prepare("SELECT * FROM account WHERE id = ?").get(accountId);
      if (!account) throw apiError(404, "member_not_found", "member is not in this channel");
      const channel = requireInviteChannel(memberMuteMatch[1]);
      // 禁言是群主专属治理动作：admin 也不代管（与移除成员的 manager 口径不同）。
      if (channel.owner_id !== humanId) {
        throw apiError(403, "channel_owner_required", "only the channel owner can mute members");
      }
      if (account.member_id === channel.owner_id) {
        throw apiError(400, "owner_cannot_be_muted", "the channel owner cannot be muted");
      }
      const active = db.prepare(
        `SELECT 1 AS ok FROM channel_member cm JOIN member m ON m.id = cm.member_id
         WHERE cm.channel_id=? AND cm.member_id=? AND cm.left_at IS NULL
           AND m.deleted_at IS NULL AND m.kind='human'`,
      ).get(channel.id, account.member_id);
      if (!active) throw apiError(404, "member_not_found", "member is not in this channel");
      const body = parseJson(rawBody);
      if (typeof body?.muted !== "boolean") {
        throw apiError(400, "invalid_muted", "muted must be a boolean");
      }
      const reason = String(body?.reason || "").trim().slice(0, 500)
        || (body.muted ? "muted by owner" : "unmuted by owner");
      withTransaction(db, () => {
        db.prepare("UPDATE channel_member SET muted_at=? WHERE channel_id=? AND member_id=?")
          .run(body.muted ? now() : null, channel.id, account.member_id);
        writeAudit(db, {
          actor: req.ctx?.accountId || humanId,
          action: body.muted ? "channel_member_muted" : "channel_member_unmuted",
          targetRef: channel.id,
          reason,
        });
      });
      hub?.events.emit("channel.members.changed", {
        channelId: channel.id,
        parentChannelId: channel.parent_channel_id || null,
      });
      json(res, 200, {
        ok: true,
        channelId: channel.id,
        accountId: account.id,
        muted: body.muted,
        humans: humanChannelMembers(db, getChannelById(db, channel.id)),
      });
      return true;
    }

    const memberDeleteMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/members\/([^/]+)$/);
    if (memberDeleteMatch && req.method === "DELETE") {
      const accountId = decodeURIComponent(memberDeleteMatch[2]);
      const account = db.prepare("SELECT * FROM account WHERE id = ?").get(accountId);
      // 非账号 id 交给 humanApi 既有的「自己的 Agent」移除路由处理。
      if (!account) return false;
      const channel = requireInviteChannel(memberDeleteMatch[1]);
      requireManager(req, channel, humanId);
      // L-05：频道当前 owner 不可被移除（v1 不做 admin 强删与 owner 转移）。
      if (account.member_id === channel.owner_id) {
        throw apiError(400, "owner_cannot_be_removed", "the channel owner cannot be removed");
      }
      if (account.member_id === humanId) {
        throw apiError(400, "cannot_remove_self", "use leave to exit the channel");
      }
      const active = db.prepare(
        "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
      ).get(channel.id, account.member_id);
      if (!active) throw apiError(404, "member_not_found", "member is not in this channel");
      const body = parseJson(rawBody);
      const reason = String(body?.reason || "").trim().slice(0, 500);
      if (!reason) throw apiError(400, "reason_required", "a reason is required when removing a member");
      const cascaded = withTransaction(db, () => {
        const agents = cascadeAgentsOf(channel, account.member_id, {
          actor: req.ctx?.accountId || humanId,
          reason: "cascade_from_human",
        });
        removeChannelMember(db, channel.id, account.member_id);
        writeAudit(db, {
          actor: req.ctx?.accountId || humanId,
          action: "channel_member_removed",
          targetRef: channel.id,
          reason,
        });
        return agents;
      });
      hub?.events.emit("channel.membership", {
        channelId: channel.id,
        parentChannelId: channel.parent_channel_id || null,
        memberId: account.member_id,
        accountId: account.id,
        member: false,
      });
      emitAgentRosterChanges(channel, cascaded);
      hub?.events.emit("channel.members.changed", {
        channelId: channel.id,
        parentChannelId: channel.parent_channel_id || null,
      });
      notifyCascadeReceipt(channel, account.member_id, cascaded);
      const current = getChannelById(db, channel.id);
      json(res, 200, {
        ok: true,
        channelId: channel.id,
        removed: account.id,
        humans: humanChannelMembers(db, current),
        agents: listChannelMembers(db, channel.id).filter((member) => member.kind === "agent").length,
      });
      return true;
    }

    return false;
  }

  return { handle };
}
