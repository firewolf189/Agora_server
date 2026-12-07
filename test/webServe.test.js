import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVE = path.join(HERE, "..", "web", "serve.mjs");

// serve.mjs 必须把 /device 与 /api 一并代理到 API：
// 设备授权页经 Web origin 访问时与控制台同源，才能复用已登录会话（免二次登录）。
test("serve.mjs proxies /device and /api so the approval page shares the Web origin", async (t) => {
  const app = createApp({ dbPath: ":memory:" });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  const apiPort = app.server.address().port;

  const webPort = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [SERVE], {
    env: { ...process.env, PORT: String(webPort), HOST: "127.0.0.1", API_PORT: String(apiPort), API_HOST: "127.0.0.1" },
    stdio: "ignore",
  });
  t.after(() => child.kill());
  const webBase = `http://127.0.0.1:${webPort}`;
  let up = false;
  for (let i = 0; i < 50; i += 1) {
    try {
      const probe = await fetch(`${webBase}/healthz`);
      if (probe.ok) { up = true; break; }
    } catch { /* 尚未监听 */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(up, "serve.mjs did not come up");

  // /device 经 Web origin 代理返回自足授权页（而非 SPA fallback）。
  const device = await fetch(`${webBase}/device?code=ABCD-5545`);
  assert.equal(device.status, 200);
  const html = await device.text();
  assert.ok(html.includes("/api/auth/device/approve"));
  assert.ok(html.includes("localStorage.getItem('agora-token')"));

  // /api 代理透传鉴权语义：未登录 401。
  const unauthenticated = await fetch(`${webBase}/api/auth/device/requests`);
  assert.equal(unauthenticated.status, 401);
});

// 文本资源 gzip：无 nginx 兜底的部署（A 机直连 serve.mjs）靠这里压缩，
// 否则 586KB JS 裸传拖慢首屏。identity 请求必须保持原样。
test("serve.mjs gzips text assets for gzip clients and leaves identity untouched", async (t) => {
  const { writeFileSync, rmSync, mkdirSync } = await import("node:fs");
  const { gunzipSync } = await import("node:zlib");
  const dist = path.join(HERE, "..", "web", "dist");
  mkdirSync(dist, { recursive: true });
  const fixture = path.join(dist, "__gzip-test.txt");
  const body = "agora-gzip-fixture\n".repeat(200); // > 1024B 压缩阈值
  writeFileSync(fixture, body);
  t.after(() => rmSync(fixture, { force: true }));

  const webPort = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [SERVE], {
    env: { ...process.env, PORT: String(webPort), HOST: "127.0.0.1", API_PORT: "8787", API_HOST: "127.0.0.1" },
    stdio: "ignore",
  });
  t.after(() => child.kill());
  const webBase = `http://127.0.0.1:${webPort}`;
  let up = false;
  for (let i = 0; i < 50; i += 1) {
    try {
      const probe = await fetch(`${webBase}/__gzip-test.txt`, { headers: { "Accept-Encoding": "identity" } });
      if (probe.ok) { up = true; break; }
    } catch { /* 尚未监听 */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(up, "serve.mjs did not come up");

  // fetch(undici) 会自动解压 gzip，这里用原始 http 拿未解压字节验证压缩真实性。
  const { get } = await import("node:http");
  const raw = await new Promise((resolve, reject) => {
    get(`${webBase}/__gzip-test.txt`, { headers: { "Accept-Encoding": "gzip" } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    }).on("error", reject);
  });
  assert.equal(raw.headers["content-encoding"], "gzip");
  assert.equal(gunzipSync(raw.body).toString("utf8"), body);

  const plain = await fetch(`${webBase}/__gzip-test.txt`, { headers: { "Accept-Encoding": "identity" } });
  assert.equal(plain.headers.get("content-encoding"), null);
  assert.equal(await plain.text(), body);
});