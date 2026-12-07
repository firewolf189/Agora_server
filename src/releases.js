import fs from "node:fs";
import path from "node:path";
import { json } from "./http.js";

// 自建客户端发布源：只读静态服务 releaseDir 下的 manifest 与二进制资产。
// 协议与客户端 kReleaseSource 对齐：
//   GET /releases/computer/manifest.json            -> { version }
//   GET /releases/computer/<version>/manifest.json  -> { targets: { <platformKey>: { file, sha256, size } } }
//   GET /releases/computer/<version>/<file>         -> 二进制字节流（支持 Range/206 断点续传）
const PREFIX = "/releases/computer/";

// 解析单段 Range（bytes=start-end / bytes=start- / bytes=-suffix）。
// 客户端 K 升级断点续传只发 bytes=N-；多段或非法语法按 RFC 忽略、回退 200 全量。
// 不可满足（start 越界或为 0 长度 suffix）返回 unsatisfiable → 416。
function parseRange(header, size) {
  if (typeof header !== "string") return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  let start;
  let end;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0) return { unsatisfiable: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start >= size || start > end) return { unsatisfiable: true };
  return { start, end };
}

export function createReleaseStore({ directory }) {
  const root = path.resolve(directory);
  return async function handleReleases(req, res, url) {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    if (!url.pathname.startsWith(PREFIX)) return false;
    let rel;
    try {
      rel = decodeURIComponent(url.pathname.slice(PREFIX.length));
    } catch {
      json(res, 400, { code: "invalid_release_path" });
      return true;
    }
    // 拒绝空段、当前目录与父目录段，防路径穿越；只服务普通文件。
    if (!rel || rel.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
      json(res, 404, { code: "release_not_found", path: url.pathname });
      return true;
    }
    const filePath = path.join(root, rel);
    if (!filePath.startsWith(root + path.sep)) {
      json(res, 404, { code: "release_not_found", path: url.pathname });
      return true;
    }
    let stat;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      json(res, 404, { code: "release_not_found", path: url.pathname });
      return true;
    }
    if (!stat.isFile()) {
      json(res, 404, { code: "release_not_found", path: url.pathname });
      return true;
    }
    const contentType = filePath.endsWith(".json")
      ? "application/json; charset=utf-8"
      : "application/octet-stream";
    // 支持 Range/206：客户端下载超时后凭 incoming/*.part 断点续传，
    // 恒 200 会迫使客户端删 part 从零重下，大包在慢链路下永远下不完。
    const range = parseRange(req.headers.range, stat.size);
    if (range?.unsatisfiable) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}`, "Accept-Ranges": "bytes" });
      res.end();
      return true;
    }
    if (range) {
      res.writeHead(206, {
        "Content-Type": contentType,
        "Content-Length": range.end - range.start + 1,
        "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}`,
        "Cache-Control": "no-store",
        "Accept-Ranges": "bytes",
      });
      if (req.method === "HEAD") {
        res.end();
        return true;
      }
      const stream = fs.createReadStream(filePath, { start: range.start, end: range.end });
      stream.on("error", () => res.destroy());
      stream.pipe(res);
      return true;
    }
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": stat.size,
      "Cache-Control": "no-store",
      "Accept-Ranges": "bytes",
    });
    if (req.method === "HEAD") {
      res.end();
      return true;
    }
    const stream = fs.createReadStream(filePath);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
    return true;
  };
}