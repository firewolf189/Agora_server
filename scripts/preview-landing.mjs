// 本地预览：1:1 模拟 B 机 nginx 新布局，用于部署前验收。
//   /            -> landing/          （宣传首页，静态）
//   /docs/...    -> docs-dist/        （文档站，静态）
//   /app/...     -> 127.0.0.1:5175    （去 /app 前缀反代 web/serve.mjs）
//   /api/ /device /healthz -> 127.0.0.1:8787（本机活库 API）
// 用法:
//   PORT=5175 HOST=127.0.0.1 API_PORT=8787 node web/serve.mjs   # 先起 web
//   PORT=8090 node scripts/preview-landing.mjs                  # 再起本预览
import http from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LANDING = path.join(ROOT, "landing");
const DOCS = process.env.DOCS_DIR || path.join(ROOT, "docs-dist");
const PORT = Number(process.env.PORT || 8090);
const WEB_PORT = Number(process.env.WEB_PORT || 5175);
const API_PORT = Number(process.env.API_PORT || 8787);

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8", ".map": "application/json; charset=utf-8",
};

function sendFile(res, filePath, status = 200) {
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(status, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": "no-cache",
  });
  createReadStream(filePath).pipe(res);
}

function serveStatic(res, rootDir, urlPath, fallbackIndex = false) {
  const decoded = decodeURIComponent(urlPath);
  let filePath = path.normalize(path.join(rootDir, decoded));
  if (!filePath.startsWith(rootDir + path.sep) && filePath !== rootDir) {
    res.writeHead(403).end();
    return;
  }
  if (existsSync(filePath) && statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, "index.html");
  }
  if (existsSync(filePath) && statSync(filePath).isFile()) {
    sendFile(res, filePath);
    return;
  }
  if (fallbackIndex) {
    sendFile(res, path.join(rootDir, "index.html"));
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
}

function proxy(req, res, port, rewritePath = null) {
  const upstream = http.request(
    {
      host: "127.0.0.1", port, method: req.method,
      path: rewritePath ?? req.url,
      headers: { ...req.headers, host: `127.0.0.1:${port}` },
    },
    (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res); // SSE 流式透传
      up.on("error", () => res.destroy());
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "upstream_unavailable", port }));
  });
  req.pipe(upstream);
  req.on("error", () => upstream.destroy());
  res.on("close", () => upstream.destroy());
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const p = url.pathname;
  // API 直达（与 nginx 新站点一致）
  if (p.startsWith("/api/") || p === "/device" || p === "/healthz") {
    proxy(req, res, API_PORT);
    return;
  }
  // 控制台：去 /app 前缀反代 web（serve.mjs 看到的路径与旧布局完全一致）
  if (p === "/app" || p.startsWith("/app/")) {
    const stripped = p === "/app" ? "/" : p.slice(4) || "/";
    proxy(req, res, WEB_PORT, stripped + url.search);
    return;
  }
  // 文档站
  if (p === "/docs" || p.startsWith("/docs/")) {
    serveStatic(res, DOCS, p === "/docs" ? "/" : p.slice(5) || "/", true);
    return;
  }
  // 首页（单页，未知路径回 index）
  serveStatic(res, LANDING, p, true);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[preview] http://127.0.0.1:${PORT}  (/ -> landing, /docs -> docs-dist, /app -> :${WEB_PORT}, /api -> :${API_PORT})`);
});