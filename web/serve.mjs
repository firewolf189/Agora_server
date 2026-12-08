// Raft WebUI 生产托管（零依赖）：静态 dist + /api、/healthz、/device 反向代理到本机 API。
// /device 走代理是为了让设备授权页与 Web 控制台同源，复用已登录会话（免二次登录）。
// 用法: PORT=5174 HOST=0.0.0.0 API_PORT=8787 node serve.mjs
// 说明: SSE 通过流式 pipe 透传；daemon 的 WS 直连 API 端口，不经过本代理。
import http from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(ROOT, "dist");
const PORT = Number(process.env.PORT || 5174);
const HOST = process.env.HOST || "0.0.0.0";
// API 端口只认 API_PORT，绝不回落到 PORT：PORT 是 web 自身端口，
// 一旦回落会造成 /api 代理指向自己 -> 无限自环挂起（CPU 空转）。
let API_PORT = Number(process.env.API_PORT || 8787);
if (API_PORT === PORT) {
  console.error(`[serve] API_PORT(${API_PORT}) 与 web PORT 相同会导致 /api 自环，强制回落 8787`);
  API_PORT = 8787;
}
const API_HOST = process.env.API_HOST || "127.0.0.1";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

// 文本资源 gzip：A 机无 nginx 兜底，586KB JS 裸传公网是加载慢根因（B 机已在 nginx 层修）。
// 图片/字体本身已压缩不再压；按 mtime+size 缓存压缩结果，assets immutable 不会反复失效。
const GZIP_EXTS = new Set([".html", ".js", ".mjs", ".css", ".json", ".svg", ".txt", ".map"]);
const gzipCache = new Map();

function gzipBody(filePath, stat) {
  const cached = gzipCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.buf;
  const buf = gzipSync(readFileSync(filePath), { level: 5 });
  gzipCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, buf });
  return buf;
}

function sendFile(req, res, filePath, status = 200) {
  const ext = path.extname(filePath).toLowerCase();
  const headers = { "Content-Type": MIME[ext] || "application/octet-stream" };
  headers["Cache-Control"] = filePath.includes(`${path.sep}assets${path.sep}`)
    ? "public, max-age=31536000, immutable"
    : "no-cache";
  const stat = statSync(filePath);
  if (GZIP_EXTS.has(ext) && stat.size >= 1024 && /\bgzip\b/.test(req.headers["accept-encoding"] || "")) {
    const buf = gzipBody(filePath, stat);
    headers["Content-Encoding"] = "gzip";
    headers["Content-Length"] = buf.length;
    headers.Vary = "Accept-Encoding";
    res.writeHead(status, headers);
    res.end(req.method === "HEAD" ? undefined : buf);
    return;
  }
  res.writeHead(status, headers);
  createReadStream(filePath).pipe(res);
}

// 追加本跳对端地址，而不是原样透传客户端自带的 X-Forwarded-For：
// API 侧从右往左找第一个非可信地址，直接访问本端口的伪造值会被真实对端覆盖/顶替。
function forwardedFor(req) {
  const peer = req.socket?.remoteAddress || "";
  const existing = req.headers["x-forwarded-for"];
  return existing ? `${existing}, ${peer}` : peer;
}

function proxy(req, res) {
  const upstream = http.request(
    {
      host: API_HOST,
      port: API_PORT,
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: `${API_HOST}:${API_PORT}`, "x-forwarded-for": forwardedFor(req) },
    },
    (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res); // 流式透传，SSE 不缓冲
      up.on("error", () => res.destroy());
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "upstream_unavailable" }));
  });
  req.pipe(upstream);
  req.on("error", () => upstream.destroy());
  res.on("close", () => upstream.destroy());
}

// 邀请链接卡片：钉钉/微信等爬虫只读裸 HTML 的 title/description（不执行 JS），
// SPA 静态 index.html 只会显示全站默认文案。/app/join/<token> 服务端取邀请预览
// 注入「Agora 某某邀请你进入某某频道」；取不到（失效/超时/API 挂）回落静态页，链接不坏。
// 两种路径形态都认：直连/A 机见 /app/join/<token>；B 机 nginx 443 的
// location /app/ proxy_pass 尾斜杠剥掉 /app 前缀，上游只见 /join/<token>。
const JOIN_PATH = /^\/(?:app\/)?join\/([^/]+)\/?$/;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]
  ));
}

function fetchInvitePreview(token) {
  return new Promise((resolve) => {
    const upstream = http.request(
      {
        host: API_HOST,
        port: API_PORT,
        method: "GET",
        path: `/api/invites/${encodeURIComponent(token)}`,
        timeout: 1500,
      },
      (up) => {
        if (up.statusCode !== 200) {
          up.resume();
          resolve(null);
          return;
        }
        let body = "";
        up.setEncoding("utf8");
        up.on("data", (chunk) => {
          body += chunk;
          if (body.length > 64 * 1024) upstream.destroy();
        });
        up.on("end", () => {
          try { resolve(JSON.parse(body)); } catch { resolve(null); }
        });
        up.on("error", () => resolve(null));
      },
    );
    upstream.on("timeout", () => upstream.destroy());
    upstream.on("error", () => resolve(null));
    upstream.end();
  });
}

async function sendJoinPage(req, res, token) {
  const preview = await fetchInvitePreview(token);
  const indexPath = path.join(DIST, "index.html");
  if (!preview?.channel?.name || !existsSync(indexPath)) {
    sendFile(req, res, indexPath);
    return;
  }
  const inviter = preview.inviterName ? `${preview.inviterName} ` : "";
  const channelName = preview.channel.name;
  const suffix = /频道$/.test(channelName) ? "" : "频道";
  const text = escapeHtml(`【Agora】 ${inviter}邀请你进入${channelName}${suffix}`);
  // 替换串用函数形式：名称里若含 $& / $' 等不会被 replace 特殊解释。
  const html = readFileSync(indexPath, "utf8")
    .replace(/<title>[\s\S]*?<\/title>/, () => `<title>${text}</title>`)
    .replace(/<meta name="description" content="[^"]*"\s*\/?>/, () => `<meta name="description" content="${text}" />`)
    .replace("</head>", () => [
      `  <meta property="og:title" content="${text}" />`,
      `    <meta property="og:description" content="${text}" />`,
      '    <meta property="og:site_name" content="Agora" />',
      '    <meta property="og:type" content="website" />',
      "  </head>",
    ].join("\n"));
  const buf = Buffer.from(html, "utf8");
  res.writeHead(200, {
    "Content-Type": MIME[".html"],
    "Cache-Control": "no-cache",
    "Content-Length": buf.length,
  });
  res.end(req.method === "HEAD" ? undefined : buf);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (url.pathname === "/healthz" || url.pathname === "/device" || url.pathname.startsWith("/api/")) {
    proxy(req, res);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "method_not_allowed" }));
    return;
  }
  const decoded = decodeURIComponent(url.pathname);
  const joinMatch = decoded.match(JOIN_PATH);
  if (joinMatch) {
    sendJoinPage(req, res, joinMatch[1]);
    return;
  }
  const filePath = path.normalize(path.join(DIST, decoded));
  if (!filePath.startsWith(DIST + path.sep) && filePath !== DIST) {
    res.writeHead(403).end();
    return;
  }
  if (existsSync(filePath) && statSync(filePath).isFile()) {
    sendFile(req, res, filePath);
    return;
  }
  // SPA fallback
  sendFile(req, res, path.join(DIST, "index.html"));
});

server.listen(PORT, HOST, () => {
  console.log(`Raft WebUI listening on http://${HOST}:${PORT} (proxy -> ${API_HOST}:${API_PORT})`);
});