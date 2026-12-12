import crypto from "node:crypto";
import { ALL_CHANNEL_NAME, assertChannelMember, getChannelById } from "./channels.js";
import { config } from "./config.js";
import { now, withTransaction } from "./db.js";
import { json } from "./http.js";
import { uuid } from "./ids.js";
import { getMessageById, listMessages, toHumanMessage } from "./messages.js";

// 只读分享链接：token 是能力凭证（随 URL 下发），登录用户凭链接可读、不可写。
// 表结构按「每会话一行」约束（channel_id 唯一），重新分享复用同一行只换 token，
// 不按分享次数/访问次数追加记录 —— 表规模被会话数封顶，不随使用量增长。
const SHARE_PAGE_LIMIT = 50;

function apiError(status, code, message) {
  const error = new Error(message);
  error.statusCode = status;
  error.code = code;
  return error;
}

function tokenDigest(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function shareUrl(publicUrl, token) {
  const base = String(publicUrl || "").replace(/\/+$/, "");
  return `${base}/app/share/${token}`;
}

function channelSummary(channel) {
  return {
    id: channel.id,
    name: channel.name,
    kind: channel.kind,
    shortId: channel.short_id || null,
    parentChannelId: channel.parent_channel_id || null,
    rootMessageId: channel.root_message_id || null,
    system: channel.kind === "public" && channel.name === ALL_CHANNEL_NAME,
  };
}

function writeAudit(db, { actor, action, targetRef, reason }) {
  db.prepare(
    `INSERT INTO admin_audit (id, actor, action, target, target_ref, reason, created_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(uuid(), actor, action, "channel", targetRef, reason, now());
}

function creatorView(db, memberId) {
  const member = memberId
    ? db.prepare("SELECT id, name, display_name FROM member WHERE id = ?").get(memberId)
    : null;
  return member
    ? { id: member.id, name: member.name, displayName: member.display_name || member.name }
    : null;
}

function shareView(db, row, publicUrl, { canRevoke = false } = {}) {
  return {
    id: row.id,
    channelId: row.channel_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: creatorView(db, row.created_by_id),
    // 旧行（无明文 token）无法再次复制，前端引导重新生成。
    url: row.token ? shareUrl(publicUrl, row.token) : null,
    canRevoke,
  };
}

function activeShareByChannel(db, channelId) {
  return db.prepare(
    "SELECT * FROM channel_share WHERE channel_id = ? AND revoked_at IS NULL",
  ).get(channelId) || null;
}

// 附件下载的分享校验：附着消息属于分享会话即可读（线程附件 channel_id 即 thread）。
export function channelIdForShareToken(db, token) {
  if (!token) return null;
  const row = db.prepare(
    "SELECT channel_id FROM channel_share WHERE token_hash = ? AND revoked_at IS NULL",
  ).get(tokenDigest(token));
  if (!row) return null;
  const channel = getChannelById(db, row.channel_id);
  if (!channel || channel.archived_at) return null;
  return channel.id;
}

// SQLite 本地不需要 TDDL 那种批量装配，直接逐条 map 即可。
function toHumanViews(db, rows) {
  return rows.map((row) => toHumanMessage(db, row));
}

export function createShareApi({ db, hub, publicUrl }) {
  function requireChannelById(rawId) {
    const channel = getChannelById(db, decodeURIComponent(rawId));
    if (!channel || channel.archived_at) {
      throw apiError(404, "channel_not_found", "channel does not exist");
    }
    return channel;
  }

  function canRevoke(req, channel, row, humanId) {
    return row.created_by_id === humanId
      || channel.owner_id === humanId
      || req.ctx?.role === "admin";
  }

  function requireShareByToken(token) {
    const row = db.prepare(
      "SELECT * FROM channel_share WHERE token_hash = ?",
    ).get(tokenDigest(token));
    if (!row || row.revoked_at) {
      throw apiError(404, "share_not_found", "share link is invalid or has been stopped");
    }
    const channel = getChannelById(db, row.channel_id);
    if (!channel || channel.archived_at) {
      throw apiError(404, "channel_not_found", "the shared conversation no longer exists");
    }
    return { row, channel };
  }

  function viewerIsMember(channel, humanId) {
    return Boolean(db.prepare(
      "SELECT 1 AS ok FROM channel_member WHERE channel_id=? AND member_id=? AND left_at IS NULL",
    ).get(channel.id, humanId));
  }

  function conversationPayload({ row, channel }, humanId, pageOptions = {}) {
    const page = listMessages(db, channel.id, { limit: SHARE_PAGE_LIMIT, ...pageOptions });
    const rootMessage = channel.kind === "thread" && channel.root_message_id
      ? getMessageById(db, channel.root_message_id)
      : null;
    const parent = channel.parent_channel_id ? getChannelById(db, channel.parent_channel_id) : null;
    const creator = creatorView(db, row.created_by_id);
    return {
      readOnly: true,
      share: {
        createdAt: row.created_at,
        createdBy: creator,
      },
      channel: channelSummary(channel),
      parent: parent && !parent.archived_at ? channelSummary(parent) : null,
      member: viewerIsMember(channel, humanId),
      ...page,
      rootMessage: rootMessage && rootMessage.channel_id !== channel.id
        ? toHumanMessage(db, rootMessage)
        : null,
      messages: toHumanViews(db, page.messages),
    };
  }

  function openShareEvents(req, res, url, channel) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");

    const write = (event, payload, id) => {
      if (res.writableEnded) return false;
      const lines = [];
      if (id !== undefined) lines.push(`id: ${id}`);
      lines.push(`event: ${event}`, `data: ${JSON.stringify(payload)}`, "", "");
      return res.write(lines.join("\n"));
    };

    let lastSeq = Math.max(0, Number(req.headers["last-event-id"] || url.searchParams.get("since")) || 0);
    let closed = false;
    const sendMessage = (message) => {
      if (message?.channelId !== channel.id) return;
      const seq = Number(message.seq);
      if (seq <= lastSeq) return;
      if (write("message.created", { message }, seq)) lastSeq = seq;
    };
    const heartbeat = setInterval(() => write("heartbeat", {}), 15_000);
    heartbeat.unref();
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      hub?.events.off("message.created", sendMessage);
    };
    hub?.events.on("message.created", sendMessage);
    req.once("close", cleanup);
    res.once("close", cleanup);

    let cursor = lastSeq;
    for (;;) {
      const page = listMessages(db, channel.id, { after: cursor, limit: 200 });
      if (page.messages.length === 0) break;
      for (const message of toHumanViews(db, page.messages)) sendMessage(message);
      cursor = Number(page.messages.at(-1).seq);
      if (page.messages.length < 200) break;
    }
  }

  async function handle(req, res, url) {
    const humanId = req.ctx?.humanId || config.humanId;

    const channelSharesMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/shares$/);
    if (channelSharesMatch && (req.method === "GET" || req.method === "POST")) {
      const channel = requireChannelById(channelSharesMatch[1]);
      assertChannelMember(db, channel.id, humanId);
      if (req.method === "GET") {
        const row = activeShareByChannel(db, channel.id);
        json(res, 200, {
          share: row ? shareView(db, row, publicUrl, { canRevoke: canRevoke(req, channel, row, humanId) }) : null,
        });
        return true;
      }
      const existing = activeShareByChannel(db, channel.id);
      if (existing) {
        json(res, 200, {
          share: shareView(db, existing, publicUrl, { canRevoke: canRevoke(req, channel, existing, humanId) }),
          reused: true,
        });
        return true;
      }
      const token = crypto.randomBytes(32).toString("base64url");
      const at = now();
      const row = withTransaction(db, () => {
        const previous = db.prepare("SELECT * FROM channel_share WHERE channel_id = ?").get(channel.id);
        if (previous) {
          // 复用既有行：只换 token、清撤销态，表行数不随「停止/再分享」循环增长。
          db.prepare(
            `UPDATE channel_share SET token_hash=?, token=?, created_by_id=?, updated_at=?, revoked_at=NULL
             WHERE id=?`,
          ).run(tokenDigest(token), token, humanId, at, previous.id);
          return db.prepare("SELECT * FROM channel_share WHERE id = ?").get(previous.id);
        }
        const id = uuid();
        db.prepare(
          `INSERT INTO channel_share
             (id, channel_id, token_hash, token, created_by_id, created_at, updated_at, revoked_at)
           VALUES (?,?,?,?,?,?,?,NULL)`,
        ).run(id, channel.id, tokenDigest(token), token, humanId, at, at);
        return db.prepare("SELECT * FROM channel_share WHERE id = ?").get(id);
      });
      writeAudit(db, {
        actor: req.ctx?.accountId || humanId,
        action: "channel_share_created",
        targetRef: `${channel.id}:${row.id}`,
        reason: "read-only share",
      });
      json(res, 201, {
        share: shareView(db, row, publicUrl, { canRevoke: true }),
      });
      return true;
    }

    const shareDeleteMatch = url.pathname.match(/^\/api\/channels\/([^/]+)\/shares\/([^/]+)$/);
    if (shareDeleteMatch && req.method === "DELETE") {
      const channel = requireChannelById(shareDeleteMatch[1]);
      assertChannelMember(db, channel.id, humanId);
      const row = db.prepare(
        "SELECT * FROM channel_share WHERE id = ? AND channel_id = ?",
      ).get(decodeURIComponent(shareDeleteMatch[2]), channel.id);
      if (!row) throw apiError(404, "share_not_found", "share does not exist");
      if (!canRevoke(req, channel, row, humanId)) {
        throw apiError(403, "share_owner_required", "only the creator, the channel owner or an admin can stop sharing");
      }
      withTransaction(db, () => {
        if (!row.revoked_at) {
          db.prepare("UPDATE channel_share SET revoked_at=?, updated_at=? WHERE id=?")
            .run(now(), now(), row.id);
          writeAudit(db, {
            actor: req.ctx?.accountId || humanId,
            action: "channel_share_revoked",
            targetRef: `${channel.id}:${row.id}`,
            reason: "share stopped",
          });
        }
      });
      json(res, 200, { ok: true, shareId: row.id });
      return true;
    }

    const shareTokenMatch = url.pathname.match(/^\/api\/shares\/([^/]+)$/);
    if (shareTokenMatch && req.method === "GET") {
      const share = requireShareByToken(decodeURIComponent(shareTokenMatch[1]));
      json(res, 200, conversationPayload(share, humanId));
      return true;
    }

    const shareMessagesMatch = url.pathname.match(/^\/api\/shares\/([^/]+)\/messages$/);
    if (shareMessagesMatch && req.method === "GET") {
      const share = requireShareByToken(decodeURIComponent(shareMessagesMatch[1]));
      const page = listMessages(db, share.channel.id, {
        before: url.searchParams.get("before"),
        after: url.searchParams.get("after"),
        around: url.searchParams.get("around"),
        limit: url.searchParams.get("limit"),
      });
      json(res, 200, { ...page, messages: toHumanViews(db, page.messages) });
      return true;
    }

    const shareEventsMatch = url.pathname.match(/^\/api\/shares\/([^/]+)\/events$/);
    if (shareEventsMatch && req.method === "GET") {
      const share = requireShareByToken(decodeURIComponent(shareEventsMatch[1]));
      openShareEvents(req, res, url, share.channel);
      return true;
    }

    return false;
  }

  return { handle };
}
