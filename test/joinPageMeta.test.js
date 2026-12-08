// 邀请落地页链接卡片文案：serve.mjs 对 /app/join/<token> 服务端注入
// title/description/OG（爬虫不执行 JS，只读裸 HTML）。起真实 serve.mjs 子进程
// + createApp 做端到端验证；失效 token 回落静态页。
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { adminToken } from "./authHelper.js";
import { config } from "../src/config.js";
import { createChannel } from "../src/channels.js";
import { createApp } from "../src/index.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SERVE = path.join(ROOT, "web", "serve.mjs");

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

async function setup(t) {
  const app = createApp({ dbPath: ":memory:", activityBoardRefreshMs: 600_000 });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => app.close());
  const apiPort = app.server.address().port;
  const webPort = await freePort();
  const child = spawn(process.execPath, [SERVE], {
    cwd: path.join(ROOT, "web"),
    env: {
      ...process.env,
      PORT: String(webPort),
      HOST: "127.0.0.1",
      API_PORT: String(apiPort),
      API_HOST: "127.0.0.1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("serve.mjs startup timeout")), 10_000);
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (/listening on http/.test(out)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`serve.mjs exited early: ${code} ${out}`)));
  });
  const channel = createChannel(app.db, {
    kind: "public",
    name: "研发流程",
    ownerId: config.humanId,
    memberIds: [config.humanId],
  });
  return { app, base: `http://127.0.0.1:${webPort}`, channel, token: adminToken(app) };
}

async function createInvite(base, channelId, token) {
  const response = await fetch(`${base}/api/channels/${channelId}/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: "{}",
  });
  assert.equal(response.status, 201);
  const body = await response.json();
  return new URL(body.url).pathname.split("/").pop();
}

test("join page injects inviter and channel into title/description/OG for link crawlers", async (t) => {
  const { base, channel, token } = await setup(t);
  const plainToken = await createInvite(base, channel.id, token);

  const response = await fetch(`${base}/app/join/${plainToken}?utm_source=invite`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<title>【Agora】 .+邀请你进入研发流程频道<\/title>/);
  assert.match(html, /<meta name="description" content="【Agora】 .+邀请你进入研发流程频道" \/>/);
  assert.match(html, /<meta property="og:title" content="【Agora】 .+邀请你进入研发流程频道" \/>/);
  assert.match(html, /<meta property="og:site_name" content="Agora" \/>/);
  assert.doesNotMatch(html, /管理你的agents/);
});

test("join page with unknown token falls back to static index without breaking the link", async (t) => {
  const { base } = await setup(t);
  const response = await fetch(`${base}/app/join/definitely-not-a-real-token`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<title>Agora · 管理你的agents<\/title>/);
  assert.match(html, /<div id="root"><\/div>/);
});

test("nginx-stripped /join/<token> path (B machine /app/ proxy_pass) also injects copy", async (t) => {
  const { base, channel, token } = await setup(t);
  const plainToken = await createInvite(base, channel.id, token);
  const html = await (await fetch(`${base}/join/${plainToken}`)).text();
  assert.match(html, /<title>【Agora】 .+邀请你进入研发流程频道<\/title>/);
});

test("channel name already ending with 频道 is not duplicated in copy", async (t) => {
  const { app, base, token } = await setup(t);
  const channel = createChannel(app.db, {
    kind: "public",
    name: "测试频道",
    ownerId: config.humanId,
    memberIds: [config.humanId],
  });
  const plainToken = await createInvite(base, channel.id, token);
  const html = await (await fetch(`${base}/app/join/${plainToken}`)).text();
  assert.match(html, /<title>【Agora】 .+邀请你进入测试频道<\/title>/);
  assert.doesNotMatch(html, /测试频道频道/);
});