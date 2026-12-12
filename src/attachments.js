import Busboy from "busboy";
import crypto from "node:crypto";
import { createReadStream, createWriteStream, unlinkSync } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getChannelById } from "./channels.js";
import { now, withTransaction } from "./db.js";
import { uuid } from "./ids.js";

export const MAX_MESSAGE_ATTACHMENTS = 5;
export const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
// HTML reports routinely embed base64 images and chart libraries, so they get a
// roomier preview ceiling than plain text or images.
export const MAX_HTML_PREVIEW_BYTES = 5 * 1024 * 1024;
// Photos and screenshots routinely exceed the 2MB text ceiling; <img> renders
// straight from the stream without buffering into JS, so images get a roomier
// preview cap (upload itself allows 50MB).
export const MAX_IMAGE_PREVIEW_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

const EXTENSION_MIME = new Map(Object.entries({
  ".gif": "image/gif",
  ".htm": "text/html",
  ".html": "text/html",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".png": "image/png",
  ".txt": "text/plain",
  ".webp": "image/webp",
}));
const INLINE_MIME_TYPES = new Set([
  "image/gif", "image/jpeg", "image/png", "image/webp", "text/markdown", "text/plain", "text/html",
]);

function requestError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function displayFilename(value) {
  const basename = path.posix.basename(String(value || "attachment").replaceAll("\\", "/"));
  const cleaned = [...basename.replace(/[\u0000-\u001f\u007f]/g, "").trim()]
    .slice(0, 255).join("");
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "attachment";
}

function normalizeMimeType(filename, ...candidates) {
  const extensionMime = EXTENSION_MIME.get(path.extname(filename).toLowerCase());
  if (extensionMime) return extensionMime;
  for (const candidate of candidates) {
    const value = String(candidate || "").split(";", 1)[0].trim().toLowerCase();
    if (/^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/.test(value) && value.length <= 255) return value;
  }
  return "application/octet-stream";
}

// Legacy uploads stored .html files as application/octet-stream because the
// extension map did not know HTML yet. Recognize them by extension instead of
// migrating rows; the stored mime_type stays untouched.
export function effectiveAttachmentMime(attachment) {
  const mime = String(attachment.mimeType || attachment.mime_type || "").split(";", 1)[0].trim().toLowerCase();
  const filename = String(attachment.filename || "");
  if ((!mime || mime === "application/octet-stream") && /\.html?$/i.test(filename)) return "text/html";
  return mime || "application/octet-stream";
}

export function canPreviewAttachment(attachment) {
  const mime = effectiveAttachmentMime(attachment);
  const limit = mime === "text/html" ? MAX_HTML_PREVIEW_BYTES
    : mime.startsWith("image/") ? MAX_IMAGE_PREVIEW_BYTES
      : MAX_PREVIEW_BYTES;
  return INLINE_MIME_TYPES.has(mime)
    && Number(attachment.sizeBytes ?? attachment.size_bytes) <= limit;
}

export function attachmentView(row) {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    thumbnailUrl: null,
  };
}

export function listMessageAttachments(db, messageId) {
  return db.prepare(
    `SELECT a.* FROM message_attachment ma
     JOIN attachment a ON a.id=ma.attachment_id
     WHERE ma.message_id=? ORDER BY ma.position`,
  ).all(messageId).map(attachmentView);
}

export function validateMessageAttachments(db, spec) {
  if (spec.attachmentIds === undefined || spec.attachmentIds === null) return [];
  if (!Array.isArray(spec.attachmentIds)) {
    throw requestError(400, "invalid_attachments", "attachmentIds must be an array");
  }
  const ids = [...new Set(spec.attachmentIds)];
  if (ids.length > MAX_MESSAGE_ATTACHMENTS) {
    throw requestError(400, "too_many_attachments", `A message can contain at most ${MAX_MESSAGE_ATTACHMENTS} attachments`);
  }
  const messageChannel = getChannelById(db, spec.channelId);
  for (const id of ids) {
    if (typeof id !== "string" || !id.trim()) {
      throw requestError(400, "invalid_attachments", "attachmentIds must contain non-empty strings");
    }
    const attachment = db.prepare("SELECT * FROM attachment WHERE id=?").get(id);
    if (!attachment || attachment.uploader_agent_id !== spec.uploaderAgentId) {
      throw requestError(400, "attachment_not_available", "Attachment does not exist or is not owned by this agent");
    }
    let sameScope = attachment.channel_id === spec.channelId;
    if (!sameScope) {
      const attachmentChannel = getChannelById(db, attachment.channel_id);
      sameScope = attachmentChannel?.kind === "thread"
        && attachmentChannel.parent_channel_id === messageChannel?.id
        && (spec.threadId === attachmentChannel.id || spec.rootMessageId === attachmentChannel.root_message_id);
    }
    if (!sameScope) {
      throw requestError(400, "attachment_channel_mismatch", "Attachment belongs to a different channel or task thread");
    }
  }
  return ids;
}

export function linkMessageAttachments(db, messageId, attachmentIds) {
  attachmentIds.forEach((attachmentId, position) => {
    db.prepare(
      "INSERT INTO message_attachment (message_id,attachment_id,position) VALUES (?,?,?)",
    ).run(messageId, attachmentId, position);
  });
}

export function accessibleAttachment(db, attachmentId, memberId) {
  const attachment = db.prepare("SELECT * FROM attachment WHERE id=?").get(attachmentId);
  if (!attachment) return null;
  const linked = db.prepare(
    `SELECT 1 AS ok FROM message_attachment ma
     JOIN message m ON m.id=ma.message_id
     JOIN channel_member cm ON cm.channel_id=m.channel_id
     WHERE ma.attachment_id=? AND cm.member_id=? AND cm.left_at IS NULL
     LIMIT 1`,
  ).get(attachmentId, memberId);
  const hasLinks = db.prepare(
    "SELECT 1 AS linked FROM message_attachment WHERE attachment_id=? LIMIT 1",
  ).get(attachmentId);
  if (linked || (!hasLinks && attachment.uploader_agent_id === memberId)) return attachment;
  return null;
}

// 只读分享链接的附件校验：附件被分享会话里的某条消息引用即可下载。
export function attachmentInChannel(db, attachmentId, channelId) {
  const attachment = db.prepare("SELECT * FROM attachment WHERE id=?").get(attachmentId);
  if (!attachment) return null;
  const linked = db.prepare(
    `SELECT 1 AS ok FROM message_attachment ma
     JOIN message m ON m.id=ma.message_id
     WHERE ma.attachment_id=? AND m.channel_id=?
     LIMIT 1`,
  ).get(attachmentId, channelId);
  return linked ? attachment : null;
}

// Human-facing file summary. Kept separate from attachmentView() so the agent
// CLI response contract stays untouched.
export function channelFileView(row) {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: effectiveAttachmentMime(row),
    sizeBytes: Number(row.size_bytes),
    thumbnailUrl: null,
    createdAt: row.created_at,
    uploaderId: row.uploader_agent_id,
    uploaderName: row.uploader_display_name || row.uploader_name,
    channelId: row.channel_id,
    channelKind: row.channel_kind,
    channelName: row.channel_name,
    channelShortId: row.channel_short_id || null,
    parentChannelId: row.parent_channel_id || null,
    messageId: row.message_id,
    messageSeq: Number(row.message_seq),
    messageChannelId: row.message_channel_id,
  };
}

function likePattern(value) {
  return `%${String(value).replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

const FILE_TYPE_CONDITIONS = {
  document: "(a.mime_type LIKE 'text/%' OR a.mime_type='application/pdf' OR a.filename LIKE '%.html' OR a.filename LIKE '%.htm')",
  image: "a.mime_type LIKE 'image/%'",
};

function fileTypeCondition(type) {
  if (type === "other") {
    return `NOT (${FILE_TYPE_CONDITIONS.document} OR ${FILE_TYPE_CONDITIONS.image})`;
  }
  return FILE_TYPE_CONDITIONS[type] || null;
}

// A channel's files include everything shared inside its task threads, because
// agents usually upload deliverables from the thread rather than the channel.
const CHANNEL_FILES_CTE = `
  WITH scope AS (
    SELECT id FROM channel
    WHERE id=? OR (parent_channel_id=? AND kind='thread')
  ), shared AS (
    SELECT ma.attachment_id,
           m.id AS message_id, m.seq AS message_seq, m.channel_id AS message_channel_id,
           ROW_NUMBER() OVER (PARTITION BY ma.attachment_id ORDER BY m.seq, m.id) AS rn
    FROM message_attachment ma
    JOIN message m ON m.id=ma.message_id
    JOIN attachment a ON a.id=ma.attachment_id
    WHERE a.channel_id IN (SELECT id FROM scope)
  )
`;

const CHANNEL_FILES_SELECT = `
  SELECT a.*,
         up.name AS uploader_name, up.display_name AS uploader_display_name,
         c.kind AS channel_kind, c.name AS channel_name, c.short_id AS channel_short_id,
         c.parent_channel_id,
         s.message_id, s.message_seq, s.message_channel_id
  FROM attachment a
  JOIN shared s ON s.attachment_id=a.id AND s.rn=1
  JOIN member up ON up.id=a.uploader_agent_id
  JOIN channel c ON c.id=a.channel_id
`;

// Only shared files are listed: an upload that was never attached to a message
// is an orphan awaiting cleanup and is not downloadable by humans anyway.
const CHANNEL_FILES_MEMBER_FILTER = `
  AND EXISTS (
    SELECT 1 FROM channel_member cm
    WHERE cm.channel_id=a.channel_id AND cm.member_id=? AND cm.left_at IS NULL
  )
`;

function fileFilterClauses({ query, type, uploaderId }) {
  const clauses = [];
  const params = [];
  const trimmed = String(query ?? "").trim();
  if (trimmed) {
    clauses.push("AND a.filename LIKE ? ESCAPE '\\'");
    params.push(likePattern(trimmed));
  }
  const typeCondition = fileTypeCondition(type);
  if (typeCondition) clauses.push(`AND ${typeCondition}`);
  if (uploaderId) {
    clauses.push("AND a.uploader_agent_id=?");
    params.push(uploaderId);
  }
  return { sql: clauses.join("\n  "), params };
}

export function countChannelFiles(db, channelId, memberId) {
  const row = db.prepare(
    `SELECT COUNT(*) AS count FROM attachment a
     WHERE (a.channel_id=? OR a.channel_id IN (
       SELECT id FROM channel WHERE parent_channel_id=? AND kind='thread'))
     AND EXISTS (SELECT 1 FROM message_attachment ma WHERE ma.attachment_id=a.id)
     ${CHANNEL_FILES_MEMBER_FILTER}`,
  ).get(channelId, channelId, memberId);
  return Number(row?.count || 0);
}

export function listChannelFiles(db, channelId, memberId, options = {}) {
  const limit = Math.max(1, Math.min(200, Number(options.limit) || 100));
  const filters = fileFilterClauses(options);
  const cursor = [];
  const cursorParams = [];
  if (options.before) {
    cursor.push("AND (a.created_at<? OR (a.created_at=? AND a.id<?))");
    cursorParams.push(options.before, options.before, String(options.beforeId || ""));
  }
  const baseWhere = `WHERE 1=1\n  ${CHANNEL_FILES_MEMBER_FILTER}\n  ${filters.sql}`;
  const baseParams = [channelId, channelId, memberId, ...filters.params];
  const rows = db.prepare(
    `${CHANNEL_FILES_CTE}${CHANNEL_FILES_SELECT}${baseWhere}\n  ${cursor.join("\n  ")}
     ORDER BY a.created_at DESC, a.id DESC LIMIT ?`,
  ).all(...baseParams, ...cursorParams, limit + 1);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const total = Number(db.prepare(
    `${CHANNEL_FILES_CTE}SELECT COUNT(*) AS count FROM attachment a
     JOIN shared s ON s.attachment_id=a.id AND s.rn=1\n  ${baseWhere}`,
  ).get(...baseParams).count);
  const uploaders = db.prepare(
    `${CHANNEL_FILES_CTE}
     SELECT a.uploader_agent_id AS id,
            COALESCE(up.display_name, up.name) AS name,
            COUNT(*) AS count
     FROM attachment a
     JOIN shared s ON s.attachment_id=a.id AND s.rn=1
     JOIN member up ON up.id=a.uploader_agent_id
     ${CHANNEL_FILES_MEMBER_FILTER}
     GROUP BY a.uploader_agent_id, up.display_name, up.name
     ORDER BY name`,
  ).all(channelId, channelId, memberId).map((row) => ({
    id: row.id, name: row.name, count: Number(row.count),
  }));
  return { files: page.map(channelFileView), total, hasMore, uploaders };
}

function contentDisposition(filename, disposition) {
  const safe = displayFilename(filename);
  const fallback = safe.replace(/[^\x20-\x7e]/g, "_").replaceAll("\\", "_").replaceAll('"', "_");
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

export function createAttachmentStorage({ directory, maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES }) {
  if (!directory) throw new Error("attachment storage directory is required");
  const ready = mkdir(directory, { recursive: true });

  async function discard(received) {
    if (!received?.tempPath) return;
    await unlink(received.tempPath).catch(() => {});
    received.tempPath = null;
  }

  async function receive(req) {
    await ready;
    let parser;
    try {
      parser = Busboy({
        headers: req.headers,
        // busboy defaults to latin1 for Content-Disposition params, which mangles
        // non-ASCII filenames (e.g. Chinese) into mojibake before they are stored.
        defParamCharset: "utf8",
        limits: { fileSize: maxBytes, files: 1, fields: 4, parts: 5, fieldSize: 16 * 1024 },
      });
    } catch {
      throw requestError(400, "invalid_multipart", "A valid multipart/form-data request is required");
    }
    const fields = {};
    const received = { tempPath: null, filename: null, mimeType: null, sizeBytes: 0, sha256: null };
    let fileSeen = false;
    let fileTruncated = false;
    let filesExceeded = false;
    let filePipeline = Promise.resolve();
    const parseComplete = new Promise((resolve, reject) => {
      parser.once("finish", resolve);
      parser.once("error", reject);
    });
    parser.on("field", (name, value, info) => {
      if (!info.valueTruncated && !info.nameTruncated) fields[name] = value;
    });
    parser.on("filesLimit", () => { filesExceeded = true; });
    parser.on("file", (name, stream, info) => {
      if (name !== "file" || fileSeen) {
        filesExceeded = true;
        stream.resume();
        return;
      }
      fileSeen = true;
      received.filename = displayFilename(info.filename);
      received.mimeType = normalizeMimeType(received.filename, fields.mimeType, info.mimeType);
      received.tempPath = path.join(directory, `.upload-${uuid()}`);
      const hash = crypto.createHash("sha256");
      let sizeBytes = 0;
      const meter = new Transform({
        transform(chunk, encoding, callback) {
          sizeBytes += chunk.length;
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      filePipeline = pipeline(stream, meter, createWriteStream(received.tempPath, { flags: "wx" }))
        .then(() => {
          received.sizeBytes = sizeBytes;
          received.sha256 = hash.digest("hex");
          fileTruncated = stream.truncated;
        });
    });
    req.pipe(parser);
    try {
      await parseComplete;
      await filePipeline;
      if (filesExceeded || !fileSeen) {
        throw requestError(400, "invalid_attachment_file", "Exactly one multipart file field is required");
      }
      if (fileTruncated) {
        throw requestError(413, "attachment_too_large", `Attachment exceeds the ${maxBytes}-byte limit`);
      }
      if (received.sizeBytes === 0) {
        throw requestError(400, "empty_attachment", "Empty attachments are not allowed");
      }
      received.mimeType = normalizeMimeType(received.filename, fields.mimeType, received.mimeType);
      return { fields, file: received };
    } catch (error) {
      await discard(received);
      if (error.statusCode) throw error;
      throw requestError(400, "invalid_multipart", "The multipart upload could not be read");
    }
  }

  async function create(received, { db, uploaderAgentId, channelId }) {
    await ready;
    const id = uuid();
    const storageKey = uuid();
    const finalPath = path.join(directory, storageKey);
    try {
      await rename(received.tempPath, finalPath);
      received.tempPath = null;
      const row = {
        id,
        uploader_agent_id: uploaderAgentId,
        channel_id: channelId,
        filename: received.filename,
        mime_type: received.mimeType,
        size_bytes: received.sizeBytes,
        sha256: received.sha256,
        storage_key: storageKey,
        created_at: now(),
      };
      try {
        db.prepare(
          `INSERT INTO attachment
            (id,uploader_agent_id,channel_id,filename,mime_type,size_bytes,sha256,storage_key,created_at)
           VALUES (?,?,?,?,?,?,?,?,?)`,
        ).run(
          row.id, row.uploader_agent_id, row.channel_id, row.filename, row.mime_type,
          row.size_bytes, row.sha256, row.storage_key, row.created_at,
        );
      } catch (error) {
        await unlink(finalPath).catch(() => {});
        throw error;
      }
      return row;
    } catch (error) {
      await discard(received);
      throw error;
    }
  }

  async function serve(res, row, { inline = false } = {}) {
    const filePath = path.join(directory, row.storage_key);
    let metadata;
    try {
      metadata = await stat(filePath);
      if (!metadata.isFile() || metadata.size !== Number(row.size_bytes)) throw new Error("invalid attachment file");
    } catch {
      throw requestError(500, "attachment_unavailable", "Attachment content is unavailable");
    }
    const safeInline = inline && canPreviewAttachment(row);
    const contentType = effectiveAttachmentMime(row);
    const headers = {
      "Content-Type": contentType,
      "Content-Length": Number(row.size_bytes),
      "Content-Disposition": contentDisposition(row.filename, safeInline ? "inline" : "attachment"),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    };
    // Untrusted HTML must never run against the app origin. The sandbox CSP
    // isolates it even when the URL is opened directly in a new tab; scripts
    // stay enabled so embedded charts render, but without allow-same-origin
    // they cannot read cookies, storage, or the parent page.
    if (safeInline && contentType === "text/html") {
      headers["Content-Security-Policy"] = "sandbox allow-scripts";
    }
    res.writeHead(200, headers);
    await pipeline(createReadStream(filePath), res);
  }

  function cleanupOrphans(db, { olderThanMs = 24 * 60 * 60 * 1000, currentTime = Date.now() } = {}) {
    const cutoff = new Date(currentTime - olderThanMs).toISOString();
    const rows = db.prepare(
      `SELECT a.* FROM attachment a
       WHERE a.created_at<? AND NOT EXISTS (
         SELECT 1 FROM message_attachment ma WHERE ma.attachment_id=a.id
       )`,
    ).all(cutoff);
    let removed = 0;
    withTransaction(db, () => {
      for (const row of rows) {
        const stillOrphan = !db.prepare(
          "SELECT 1 AS linked FROM message_attachment WHERE attachment_id=? LIMIT 1",
        ).get(row.id);
        if (!stillOrphan) continue;
        try {
          unlinkSync(path.join(directory, row.storage_key));
        } catch (error) {
          if (error.code !== "ENOENT") continue;
        }
        db.prepare("DELETE FROM attachment WHERE id=?").run(row.id);
        removed += 1;
      }
    });
    return removed;
  }

  return { receive, create, discard, serve, cleanupOrphans, directory, maxBytes };
}
