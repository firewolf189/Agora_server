import Busboy from "busboy";
import crypto from "node:crypto";
import { createReadStream, unlinkSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

// 头像上传独立于附件存储：小文件（≤1MiB）内存缓冲即可，无需临时文件流水线；
// key 为 16 字节随机 hex + 扩展名，公开读靠不可猜 key（与邀请 token 同口径），
// 响应带 immutable 长缓存（内容寻址，换头像=换 URL）。
export const DEFAULT_MAX_AVATAR_BYTES = 1024 * 1024;
export const MAX_AVATAR_DIMENSION = 1024;
export const AVATAR_KEY_RE = /^[a-f0-9]{32}\.(png|jpg|webp)$/;

const AVATAR_MIME = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

function requestError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

// 魔数 + 文件头维度解析：只认 PNG/JPEG/WebP 静态图（拒 SVG/GIF/HEIC 等
// 可执行或动图格式），维度上限防解压炸弹式超大图。解析失败一律拒收。
export function inspectAvatar(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // PNG：8 字节签名 + IHDR（宽高在 16/20 偏移，大端）。
  if (buffer.length >= 24 && buffer.readUInt32BE(0) === 0x89504e47
    && buffer.readUInt32BE(4) === 0x0d0a1a0a) {
    return {
      ext: "png",
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  }
  // JPEG：扫描段找到 SOFn（排除 DHT/JPG/DAC 三个非帧头段）。
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    let pos = 2;
    while (pos + 9 < buffer.length) {
      if (buffer[pos] !== 0xff) break;
      const marker = buffer[pos + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        pos += 2;
        continue;
      }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return {
          ext: "jpg",
          height: buffer.readUInt16BE(pos + 5),
          width: buffer.readUInt16BE(pos + 7),
        };
      }
      if (marker === 0xda) break; // SOS 之后是熵编码数据，不再有帧头
      pos += 2 + buffer.readUInt16BE(pos + 2);
    }
    return null;
  }
  // WebP：RIFF 容器，按首个块类型取维度（VP8 有损 / VP8L 无损 / VP8X 扩展）。
  if (buffer.length >= 30 && buffer.toString("ascii", 0, 4) === "RIFF"
    && buffer.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buffer.toString("ascii", 12, 16);
    if (chunk === "VP8 ") {
      return {
        ext: "webp",
        width: buffer.readUInt16LE(26) & 0x3fff,
        height: buffer.readUInt16LE(28) & 0x3fff,
      };
    }
    if (chunk === "VP8L") {
      const bits = buffer.readUInt32LE(21);
      return { ext: "webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") {
      return {
        ext: "webp",
        width: 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)),
        height: 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)),
      };
    }
  }
  return null;
}

export function createAvatarStorage({ directory, maxBytes = DEFAULT_MAX_AVATAR_BYTES }) {
  if (!directory) throw new Error("avatar storage directory is required");
  const ready = mkdir(directory, { recursive: true });

  // multipart 单文件流式收集到内存（fileSize 上限兜住内存占用），
  // 校验通过后一次性落盘为最终 key，无临时文件/重命名环节。
  async function receive(req) {
    await ready;
    let parser;
    try {
      parser = Busboy({
        headers: req.headers,
        limits: { fileSize: maxBytes, files: 1, fields: 0, parts: 1 },
      });
    } catch {
      throw requestError(400, "invalid_multipart", "A valid multipart/form-data request is required");
    }
    const chunks = [];
    let fileSeen = false;
    let truncated = false;
    const parseComplete = new Promise((resolve, reject) => {
      parser.once("finish", resolve);
      parser.once("error", reject);
    });
    parser.on("file", (name, stream) => {
      if (name !== "file" || fileSeen) {
        stream.resume();
        return;
      }
      fileSeen = true;
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("limit", () => { truncated = true; });
    });
    req.pipe(parser);
    try {
      await parseComplete;
    } catch {
      throw requestError(400, "invalid_multipart", "The multipart upload could not be read");
    }
    if (!fileSeen) {
      throw requestError(400, "invalid_avatar_file", "Exactly one multipart file field is required");
    }
    if (truncated) {
      throw requestError(413, "avatar_too_large", `Avatar exceeds the ${maxBytes}-byte limit`);
    }
    const buffer = Buffer.concat(chunks);
    if (buffer.length === 0) {
      throw requestError(400, "empty_avatar", "Empty avatars are not allowed");
    }
    const image = inspectAvatar(buffer);
    if (!image) {
      throw requestError(415, "invalid_avatar_type", "Avatar must be a PNG, JPEG, or WebP image");
    }
    if (image.width < 1 || image.height < 1
      || image.width > MAX_AVATAR_DIMENSION || image.height > MAX_AVATAR_DIMENSION) {
      throw requestError(400, "avatar_dimensions_exceeded",
        `Avatar dimensions must be at most ${MAX_AVATAR_DIMENSION}x${MAX_AVATAR_DIMENSION}`);
    }
    const key = `${crypto.randomBytes(16).toString("hex")}.${image.ext}`;
    await writeFile(path.join(directory, key), buffer, { flag: "wx" });
    return { url: `/api/avatars/${key}`, key, sizeBytes: buffer.length };
  }

  // 公开读：key 白名单正则挡住路径穿越；内容不可变故 immutable 长缓存。
  async function serve(res, key, { head = false } = {}) {
    await ready;
    if (typeof key !== "string" || !AVATAR_KEY_RE.test(key)) {
      throw requestError(404, "avatar_not_found", "Avatar is unavailable");
    }
    const filePath = path.join(directory, key);
    let metadata;
    try {
      metadata = await stat(filePath);
      if (!metadata.isFile()) throw new Error("not a file");
    } catch {
      throw requestError(404, "avatar_not_found", "Avatar is unavailable");
    }
    res.writeHead(200, {
      "Content-Type": AVATAR_MIME[path.extname(key).slice(1)],
      "Content-Length": metadata.size,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=31536000, immutable",
    });
    if (head) res.end();
    else await pipeline(createReadStream(filePath), res);
  }

  // 孤儿清理：上传后未被任何 member/channel 引用的文件（用户放弃保存等），
  // 24h 宽限后删除。引用集合两条 LIKE 批查取齐，不逐文件查库（MySQL 友好）。
  async function cleanupOrphans(db, { olderThanMs = 24 * 60 * 60 * 1000, currentTime = Date.now() } = {}) {
    await ready;
    const referenced = new Set();
    // 固定两条批查取齐引用集合（循环外 prepare），不逐文件查库。
    const memberRefs = db.prepare("SELECT avatar_url FROM member WHERE avatar_url LIKE '/api/avatars/%'");
    const channelRefs = db.prepare("SELECT avatar_url FROM channel WHERE avatar_url LIKE '/api/avatars/%'");
    for (const row of memberRefs.all()) referenced.add(row.avatar_url);
    for (const row of channelRefs.all()) referenced.add(row.avatar_url);
    const cutoff = currentTime - olderThanMs;
    let removed = 0;
    for (const name of await readdir(directory)) {
      if (!AVATAR_KEY_RE.test(name) || referenced.has(`/api/avatars/${name}`)) continue;
      const filePath = path.join(directory, name);
      try {
        const metadata = await stat(filePath);
        if (!metadata.isFile() || metadata.mtimeMs >= cutoff) continue;
        unlinkSync(filePath);
        removed += 1;
      } catch {
        // 文件已被并发清理或不可读：跳过即可
      }
    }
    return removed;
  }

  return { receive, serve, cleanupOrphans, directory, maxBytes };
}