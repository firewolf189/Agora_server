import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/index.js";
import { adminToken } from "./authHelper.js";

// 假 cli-hub：元数据 + 产物下载（带 X-CLIHub-SHA256/Size 响应头）。
// payload >1MB 以通过核心模块的非产物响应下限拦截。
async function startFakeCliHub(t) {
  const payloads = {
    "darwin-arm64": crypto.randomBytes(1_200_000),
    "linux-amd64": crypto.randomBytes(1_300_000),
  };
  const state = { delayMs: 0, wrongSha: false, versions: new Set(["1.1.5"]) };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://fake");
    setTimeout(() => {
      if (url.pathname === "/v1/tools/agora-computer") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ stable: { version: "1.1.5" }, betas: { "1.1.4": {} } }));
        return;
      }
      if (url.pathname === "/v1/tools/agora-computer/download") {
        const version = url.searchParams.get("version");
        const arch = url.searchParams.get("arch");
        const payload = payloads[`${url.searchParams.get("os")}-${arch}`];
        if (!state.versions.has(version) || !payload) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: "not_found" }));
          return;
        }
        const sha = crypto.createHash("sha256").update(payload).digest("hex");
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "X-CLIHub-SHA256": state.wrongSha ? "0".repeat(64) : sha,
          "X-CLIHub-Size": String(payload.length),
        });
        res.end(payload);
        return;
      }
      res.writeHead(404);
      res.end();
    }, state.delayMs);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}`, state, payloads };
}

async function setup(t, { releaseSeed = "1.1.4" } = {}) {
  const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-release-sync-"));
  if (releaseSeed) {
    fs.writeFileSync(path.join(releaseDir, "manifest.json"), JSON.stringify({ version: releaseSeed }));
  }
  const hub = await startFakeCliHub(t);
  const app = createApp({
    dbPath: ":memory:", publicUrl: "http://127.0.0.1:8787", releaseDir, cliHubBaseUrl: hub.base,
  });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(releaseDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const token = adminToken(app);
  const auth = { Authorization: `Bearer ${token}` };
  return { base, releaseDir, auth, hub };
}

async function pollJob(base, auth, predicate, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/api/admin/releases/status`, { headers: auth });
    const body = await res.json();
    if (predicate(body)) return body;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("pollJob 超时");
}

test("release sync API 门禁：未登录 401，member 403", async (t) => {
  const { base, auth } = await setup(t);
  const anonymous = await fetch(`${base}/api/admin/releases/status`);
  assert.equal(anonymous.status, 401);
  const registered = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "member@example.com", password: "password123", displayName: "M", acceptedTerms: true }),
  });
  assert.equal(registered.status, 201);
  const memberAuth = { Authorization: `Bearer ${(await registered.json()).token}` };
  for (const [method, path] of [["GET", "/api/admin/releases/status"], ["POST", "/api/admin/releases/sync"]]) {
    const res = await fetch(`${base}${path}`, {
      method, headers: { ...memberAuth, "Content-Type": "application/json" }, body: method === "POST" ? "{}" : undefined,
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "admin_required");
  }
  const ok = await fetch(`${base}/api/admin/releases/status`, { headers: auth });
  assert.equal(ok.status, 200);
});

test("status 透出本地发布源与 cli-hub 元数据", async (t) => {
  const { base, auth } = await setup(t);
  const body = await (await fetch(`${base}/api/admin/releases/status`, { headers: auth })).json();
  assert.equal(body.local.currentVersion, "1.1.4");
  assert.equal(body.cliHub.reachable, true);
  assert.equal(body.cliHub.stableVersion, "1.1.5");
  assert.deepEqual(body.cliHub.betas, ["1.1.4"]);
  assert.equal(body.job, null);
});

test("sync 参数校验：非法 version / channel 一律 400", async (t) => {
  const { base, auth } = await setup(t);
  const cases = [
    [{ version: "v1.1.5" }, "invalid_version"],
    [{ version: "../../etc" }, "invalid_version"],
    [{ version: "1.1.5", channel: "nightly" }, "invalid_channel"],
    [{}, "invalid_version"],
  ];
  for (const [body, code] of cases) {
    const res = await fetch(`${base}/api/admin/releases/sync`, {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, code);
  }
});

test("sync 成功：双平台落盘 + manifest 协议 + 根 manifest 最后更新", async (t) => {
  const { base, releaseDir, auth, hub } = await setup(t);
  const started = await fetch(`${base}/api/admin/releases/sync`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ version: "1.1.5", channel: "stable" }),
  });
  assert.equal(started.status, 202);
  const done = await pollJob(base, auth, (body) => body.job?.state === "success");
  assert.equal(done.job.version, "1.1.5");
  assert.equal(done.job.operator, "admin");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(releaseDir, "manifest.json"), "utf8")), { version: "1.1.5" });
  const manifest = JSON.parse(fs.readFileSync(path.join(releaseDir, "1.1.5", "manifest.json"), "utf8"));
  for (const [platformKey, arch] of [["darwin-arm64", "darwin-arm64"], ["linux-x64", "linux-amd64"]]) {
    const payload = hub.payloads[arch];
    const entry = manifest.targets[platformKey];
    assert.equal(entry.size, payload.length);
    assert.equal(entry.sha256, crypto.createHash("sha256").update(payload).digest("hex"));
    const file = path.join(releaseDir, "1.1.5", entry.file);
    assert.deepEqual(fs.readFileSync(file), payload);
  }
  // linux 落盘名必须是 x64（客户端协议口径），且发布源静态服务可读
  assert.equal(manifest.targets["linux-x64"].file, "agora-computer-linux-x64");
  const served = await fetch(`${base}/releases/computer/manifest.json`);
  assert.deepEqual(await served.json(), { version: "1.1.5" });
});

test("sync 失败：版本不存在时根 manifest 不被污染", async (t) => {
  const { base, releaseDir, auth } = await setup(t);
  const started = await fetch(`${base}/api/admin/releases/sync`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ version: "9.9.9", channel: "stable" }),
  });
  assert.equal(started.status, 202);
  const done = await pollJob(base, auth, (body) => body.job?.state === "failed");
  assert.match(done.job.error, /404/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(releaseDir, "manifest.json"), "utf8")), { version: "1.1.4" });
});

test("sync 校验：sha256 与响应头不一致即失败，不落根 manifest", async (t) => {
  const { base, releaseDir, auth, hub } = await setup(t);
  hub.state.wrongSha = true;
  await fetch(`${base}/api/admin/releases/sync`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ version: "1.1.5", channel: "stable" }),
  });
  const done = await pollJob(base, auth, (body) => body.job?.state === "failed");
  assert.match(done.job.error, /sha256/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(releaseDir, "manifest.json"), "utf8")), { version: "1.1.4" });
  // 半成品临时文件必须清理
  assert.equal(fs.existsSync(path.join(releaseDir, "1.1.5", "agora-computer-darwin-arm64.downloading")), false);
});

test("sync 单飞：运行中再次触发返回 409", async (t) => {
  const { base, auth, hub } = await setup(t);
  hub.state.delayMs = 400;
  const first = await fetch(`${base}/api/admin/releases/sync`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ version: "1.1.5", channel: "stable" }),
  });
  assert.equal(first.status, 202);
  const second = await fetch(`${base}/api/admin/releases/sync`, {
    method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ version: "1.1.5", channel: "stable" }),
  });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).code, "sync_in_progress");
  await pollJob(base, auth, (body) => body.job?.state === "success");
});

test("cli-hub 不可达时降级：reachable=false，本地发布源仍可读", async (t) => {
  const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-release-sync-"));
  fs.writeFileSync(path.join(releaseDir, "manifest.json"), JSON.stringify({ version: "1.1.4" }));
  // 指向必然拒绝连接的端口，模拟 B 机公网够不着 cli-hub
  const app = createApp({
    dbPath: ":memory:", publicUrl: "http://127.0.0.1:8787", releaseDir, cliHubBaseUrl: "http://127.0.0.1:1",
  });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(releaseDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const auth = { Authorization: `Bearer ${adminToken(app)}` };
  const body = await (await fetch(`${base}/api/admin/releases/status`, { headers: auth })).json();
  assert.equal(body.cliHub.reachable, false);
  assert.equal(body.local.currentVersion, "1.1.4");
});